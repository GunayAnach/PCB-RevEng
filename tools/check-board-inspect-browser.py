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
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, expect
from reportlab.pdfgen import canvas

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
        endpoint = urlsplit(self.path).path
        if endpoint == '/api/donor/inspect/files':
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
                expect(page.locator('#board-status')).to_have_text('8 pads · 6 nets')
                expect(page.locator('#pdf-paper canvas')).to_be_visible()
                b = page.locator('#board').bounding_box()
                page.mouse.click(b['x'] + b['width']/2, b['y'] + b['height']/2)
                expect(page.locator('#net-title')).to_have_text('+VIN · 2 connected pins')
                expect(page.locator('#hits').get_by_role('button', name='p. 2 · +VIN')).to_be_visible()
                expect(page.locator('#pins')).not_to_contain_text('R2')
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
                assert not errors, errors
                print('Browser fixture: pad → net → PDF results; bottom-side jump; PDF → component; no-match state verified.')
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
