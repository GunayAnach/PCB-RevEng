#!/usr/bin/env python3
"""Serve an isolated browser fixture; never use an active WorkBenchy board.
Run: uv run --with playwright --with reportlab python tools/check-board-inspect-browser.py
"""
import functools
import io
import json
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright, expect
from reportlab.pdfgen import canvas
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]


def fixture_pdf():
    file = io.BytesIO()
    pdf = canvas.Canvas(file, pagesize=(480, 320))
    pdf.drawString(100, 220, 'U7100')
    pdf.drawString(160, 150, '+VIN')
    pdf.showPage()
    pdf.drawString(100, 220, 'R1')
    pdf.drawString(160, 150, '+VIN')
    pdf.save()
    return file.getvalue()


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        endpoint = url.path
        if endpoint in ('/api/donor/board','/api/donor/boards'):
            meta={'board':'Laptops/Bench fixture','name':'Bench fixture','category':'Laptops',
                  'boardviews':['test.brd'],'pdfs':1,'photos':{'top':None,'bottom':None},'parts':2}
            other=meta|{'board':'Laptops/Other fixture','name':'Other fixture','photos':{'top':'photos/top.png','bottom':None}}
            value=(other if parse_qs(url.query).get('board')==[other['board']] else meta) if endpoint.endswith('/board') else {'root':'fixture','boards':[meta,other]}
        elif endpoint == '/api/donor/inspect/files':
            value = {'name': 'Browser fixture', 'boardviews': ['test.brd'], 'pdfs': ['test.pdf']}
        elif endpoint == '/api/donor/inspect/board':
            value = {'outline': [[0, 0], [100, 0], [100, 100], [0, 100]], 'pads': [
                {'x': 50, 'y': 50, 'ref': 'U7100', 'pin': '1', 'net': '+VIN', 'netId': 1, 'side': 'top'},
                {'x': 70, 'y': 50, 'ref': 'R1', 'pin': '2', 'net': '+VIN', 'netId': 1, 'side': 'bottom'},
                {'x': 70, 'y': 70, 'ref': 'R2', 'pin': '2', 'net': 'GND', 'netId': 2, 'side': 'top'},
                {'x': 10, 'y': 10, 'ref': 'R3', 'pin': '1', 'net': '+VIN', 'netId': 3, 'side': 'top'},
                {'x': 12, 'y': 20, 'ref': 'R4', 'pin': '1', 'net': None, 'netId': 4, 'side': 'top'},
                {'x': 20, 'y': 22, 'ref': 'R5', 'pin': '1', 'net': None, 'netId': 4, 'side': 'top'},
                {'x': 25, 'y': 32, 'ref': 'R6', 'pin': '1', 'net': 'R1', 'netId': 5, 'side': 'top'},
                {'x': 30, 'y': 39, 'ref': 'R7', 'pin': '1', 'net': 'R1', 'netId': 6, 'side': 'bottom'},
                {'x': 35, 'y': 35, 'ref': 'J1', 'pin': '1', 'net': 'SINGLE', 'netId': 7, 'side': 'both'},
                {'x': 38, 'y': 60, 'ref': 'B1', 'pin': '1', 'net': 'SIDES', 'netId': 8, 'side': 'top'},
                {'x': 48, 'y': 62, 'ref': 'B2', 'pin': '1', 'net': 'SIDES', 'netId': 8, 'side': 'bottom'},
                {'x': 58, 'y': 66, 'ref': 'B3', 'pin': '1', 'net': 'SIDES', 'netId': 8, 'side': 'bottom'},
            ]}
        elif endpoint == '/api/donor/inspect/pdf':
            data = fixture_pdf()
            self.send_response(200)
            self.send_header('Content-Type', 'application/pdf')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        else:
            super().do_GET()
            return
        data = json.dumps(value).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main():
    with ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Handler, directory=str(ROOT))) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(headless=True)
                page = browser.new_page(viewport={'width': 1360, 'height': 950})
                errors = []
                page.on('pageerror', lambda exc: errors.append(str(exc)))
                page.goto(f'http://127.0.0.1:{server.server_port}/board-inspect.html?board=fixtures%2Ftest')
                expect(page.locator('#board-status')).to_have_text('12 pads · 8 nets')
                expect(page.locator('#pdf-paper canvas')).to_be_visible()
                pdf_scroll=page.locator('#pdf-scroll')
                paper=page.locator('#pdf-paper canvas')
                width=paper.bounding_box()['width']
                pdf_scroll.hover()
                page.mouse.wheel(0,-170)
                page.wait_for_function('(width) => document.querySelector("#pdf-paper canvas").getBoundingClientRect().width > width * 1.1',arg=width)
                page.keyboard.press('ArrowRight')
                expect(page.locator('#page')).to_have_text('2 / 2')
                page.keyboard.press('ArrowLeft')
                expect(page.locator('#page')).to_have_text('1 / 2')
                b = page.locator('#board').bounding_box()
                expect(page.locator('#side')).to_have_value('both')
                page.mouse.click(b['x'] + b['width']/4, b['y'] + b['height']/2)
                expect(page.locator('#net-title')).to_have_text('+VIN · 2 connected pins')
                expect(page.locator('#hits').get_by_role('button', name='p. 2 · +VIN')).to_be_visible()
                expect(page.locator('#pins')).not_to_contain_text('R2')
                page.locator('#fit-net').click()
                expect(page.locator('#side')).to_have_value('both')
                page.locator('#side').select_option('top')
                page.get_by_role('button', name='R1.2 · bottom').click()
                expect(page.locator('#side')).to_have_value('bottom')
                page.locator('#hits').get_by_role('button', name='p. 2 · +VIN').click()
                expect(page.locator('#page')).to_have_text('2 / 2')
                page.locator('#pdf-paper').get_by_role('button', name='Find R1 on the board').click()
                expect(page.locator('#net-title')).to_have_text('Choose a board match')
                expect(page.locator('#pins').get_by_role('button')).to_have_count(3)
                expect(page.locator('#pins').get_by_role('button', name='R1 · net #5', exact=False)).to_be_visible()
                expect(page.locator('#pins').get_by_role('button', name='R1 · net #6', exact=False)).to_be_visible()
                page.locator('#pins').get_by_role('button', name='Component R1', exact=True).click()
                expect(page.locator('#net-title')).to_have_text('R1 · 1 pins')
                expect(page.locator('#hits')).to_have_text('p. 2 · R1')
                page.locator('#pdf-paper').get_by_role('button', name='Find +VIN on the board').click()
                expect(page.locator('#net-title')).to_have_text('Choose a net')
                page.locator('#pins').get_by_role('button', name='+VIN · net #3', exact=False).click()
                expect(page.locator('#net-title')).to_have_text('+VIN · 1 connected pins')
                expect(page.locator('#pins')).to_contain_text('R3.1')
                page.locator('#query').fill('R4.1')
                page.locator('#query').press('Enter')
                expect(page.locator('#net-title')).to_have_text('Unnamed net #4 · 2 connected pins')
                expect(page.locator('#pins')).to_contain_text('R5.1')
                page.locator('#query').fill('GND')
                page.locator('#query').press('Enter')
                expect(page.locator('#net-title')).to_have_text('GND · 1 connected pins')
                expect(page.locator('#pdf-status')).to_have_text('No exact schematic text match.')
                snapshot=lambda:page.locator('#board').evaluate('(el)=>el.toDataURL()')
                page.locator('#side').select_option('both');page.locator('#query').fill('J1.1');page.locator('#query').press('Enter')
                expect(page.locator('#net-title')).to_have_text('SINGLE · 1 connected pins')
                before=snapshot();page.locator('#show-lines').uncheck();assert snapshot()==before
                page.locator('#query').fill('B1.1');page.locator('#query').press('Enter');page.locator('#side').select_option('bottom');before=snapshot();
                page.locator('#show-lines').check();assert snapshot()!=before
                page.locator('#photo-tools summary').click()
                image=Image.new('RGB',(420,300),'#2365ad'); ImageDraw.Draw(image).ellipse((80,90,170,170),fill='#f73464'); png=io.BytesIO(); image.save(png,format='PNG')
                page.locator('#photo-file').set_input_files({'name':'fixture.png','mimeType':'image/png','buffer':png.getvalue()})
                expect(page.locator('#photo-pick')).to_be_enabled()
                page.locator('#photo-pick').click()
                photo=page.locator('#photo-image');expect(photo).to_be_visible()
                r=photo.bounding_box()
                coords=[(.17,.19),(.81,.16),(.85,.77),(.12,.83)]
                for x,y in coords: page.mouse.click(r['x']+x*r['width'],r['y']+y*r['height'])
                expect(page.locator('#photo-status')).to_contain_text('same four locations')
                r=page.locator('#board').bounding_box()
                before=page.locator('#board').evaluate('(el)=>el.toDataURL()')
                for x,y in coords: page.mouse.click(r['x']+x*r['width'],r['y']+y*r['height'])
                expect(page.locator('#photo-status')).to_contain_text('Photo aligned')
                assert page.locator('#board').evaluate('(el)=>el.toDataURL()')!=before
                page.locator('#photo-clear').click();expect(page.locator('#photo-status')).to_contain_text('Overlay removed')
                page.locator('#photo-side').select_option('bottom')
                page.locator('#photo-file').set_input_files({'name':'fixture.png','mimeType':'image/png','buffer':png.getvalue()})
                expect(page.locator('#photo-pick')).to_be_enabled()
                page.locator('#photo-pick').click();expect(photo).to_be_visible()
                r=photo.bounding_box()
                for x,y in coords: page.mouse.click(r['x']+x*r['width'],r['y']+y*r['height'])
                expect(page.locator('#photo-status')).to_contain_text('bottom board view')
                r=page.locator('#board').bounding_box()
                for x,y in coords: page.mouse.click(r['x']+x*r['width'],r['y']+y*r['height'])
                expect(page.locator('#photo-status')).to_contain_text('Photo aligned')
                page.add_init_script("localStorage.setItem('pcbreveng.tourDone','1')")
                writes=[];page.on('request', lambda r: writes.append(r.url) if '/api/donor/' in r.url and r.method!='GET' else None)
                page.goto(f'http://127.0.0.1:{server.server_port}/?view=donor')
                page.locator('.dn-board').get_by_text('Bench fixture').click()
                frame=page.frame_locator('#dn-inspector');expect(frame.locator('#board-status')).to_contain_text('12 pads')
                expect(page.locator('#dn-current')).to_contain_text('2 catalogued part(s)')
                top=page.locator('#dn-search').bounding_box(); viewer=page.locator('#dn-inspector').bounding_box()
                assert viewer['y']-(top['y']+top['height'])<20, (top,viewer)
                frame.locator('#query').fill('R4.1');frame.locator('#query').press('Enter');
                expect(page.locator('#dn-selection')).to_contain_text('R4.1')
                board_bounds=frame.locator('#board-heading').locator('..').locator('..').bounding_box()
                pdf_bounds=frame.locator('#pdf-heading').locator('..').locator('..').bounding_box()
                assert board_bounds['y']<pdf_bounds['y'] and 2.2<board_bounds['height']/pdf_bounds['height']<2.5
                page.locator('#tab-visual').click();page.locator('#tab-donor').click()
                expect(frame.locator('#query')).to_have_value('R4.1')
                page.locator('.dn-board').get_by_text('Other fixture').click()
                expect(page.locator('#dn-current')).to_contain_text('Other fixture')
                page.reload();expect(frame.locator('#board-status')).to_contain_text('12 pads')
                expect(page.locator('#dn-current')).to_contain_text('Other fixture')
                assert not writes, writes
                def failed_read(route):
                    assert route.request.method=='GET'
                    route.fulfill(status=503,json={'detail':'fixture unavailable'})
                page.route('**/api/donor/project?*',failed_read)
                page.locator('#dn-edit-inspected').click()
                expect(page.get_by_text('Cannot read donor project:',exact=False)).to_be_visible()
                assert page.evaluate('HCDonor.cur===null && !HCDonor.dirty') and not writes
                page.unroute('**/api/donor/project?*',failed_read)
                read_count=[]
                def failed_write(route):
                    if route.request.method=='GET':read_count.append(route.request.url)
                    route.fulfill(status=503,json={'detail':'fixture unavailable'})
                page.route('**/api/donor/project?*',failed_write)
                page.evaluate("HCDonor.cur={board:'Laptops/Bench fixture',info:{}}; HCDonor.dirty=true")
                page.locator('#dn-edit-inspected').click()
                expect(page.get_by_text('The current donor project could not be saved.',exact=False)).to_be_visible()
                assert page.evaluate("HCDonor.cur.board==='Laptops/Bench fixture' && HCDonor.dirty") and not read_count
                page.unroute('**/api/donor/project?*',failed_write)
                page.evaluate("HCDonor.dirty=false;State.pxPerMm=42;window.oldUndoSize=Undo.stack.length;Undo.stack.push({testMarker:true})")
                def malformed(route):
                    assert route.request.method=='GET'
                    route.fulfill(status=200,json={'app':'pcb-reveng','pxPerMm':8,'boards':[None]})
                page.route('**/api/donor/project?*',malformed)
                page.locator('#dn-edit-inspected').click()
                expect(page.get_by_text('Invalid board record in project',exact=False)).to_be_visible()
                assert page.evaluate("HCDonor.cur.board==='Laptops/Bench fixture' && State.pxPerMm===42 && Undo.stack.at(-1).testMarker")
                page.unroute('**/api/donor/project?*',malformed)
                page.evaluate('HCDonor.cur=null;HCDonor.dirty=false;Undo.stack.pop()')
                created=[]
                def missing_then_save(route):
                    if route.request.method=='GET':route.fulfill(status=404,json={'detail':'no project yet'})
                    else:
                        created.append(route.request.post_data_json)
                        route.fulfill(status=200,json={'ok':True,'parts':0})
                page.route('**/api/donor/project?*',missing_then_save)
                photo_fail=lambda route:route.fulfill(status=503,body='unavailable')
                page.route('**/api/donor/file?*',photo_fail)
                page.locator('#dn-edit-inspected').click()
                page.wait_for_function("() => HCDonor.cur?.board==='Laptops/Other fixture' && !HCDonor.opening")
                assert page.evaluate('State.layers.length===0 && !HCDonor.dirty') and not created
                page.unroute('**/api/donor/file?*',photo_fail)
                page.route('**/api/donor/file?*',lambda route: route.fulfill(status=200,content_type='image/png',body=png.getvalue()))
                page.evaluate("()=>HCDonor.open('Laptops/Other fixture')")
                page.wait_for_function("() => HCDonor.cur?.board==='Laptops/Other fixture' && State.layers.length===1 && !HCDonor.opening")
                page.wait_for_function('()=>HCDonor.lastSave>0 && !HCDonor.dirty')
                assert len(created)==1 and created[0]['boards'][0]['layers'][0]['donorSide']=='top',created
                page.unroute('**/api/donor/project?*',missing_then_save)
                existing=[]
                def prior_missing_layer(route):
                    if route.request.method=='GET':route.fulfill(status=200,json={'app':'pcb-reveng','version':2,'boards':[{'id':0,'layers':[]}]})
                    else:
                        existing.append(route.request.post_data_json)
                        route.fulfill(status=200,json={'ok':True,'parts':0})
                page.route('**/api/donor/project?*',prior_missing_layer)
                page.evaluate('()=>{HCDonor.cur=null;HCDonor.dirty=false;resetProject();}')
                page.evaluate("()=>HCDonor.open('Laptops/Other fixture')")
                page.wait_for_function('()=>HCDonor.cur?.board && !HCDonor.opening && State.layers.length===1 && !HCDonor.dirty')
                assert len(existing)==1 and existing[0]['boards'][0]['layers'][0]['donorSide']=='top',existing
                assert not errors, errors
                print('Browser fixture: cross-probe, butterfly, wheel and arrow navigation, four-point photo, embedded 70/30 layout, and board retention verified.')
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
