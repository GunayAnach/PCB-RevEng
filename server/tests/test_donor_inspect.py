import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import donor, donor_inspect, main


class DonorInspectTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.board = "Macbooks/example donor"
        self.folder = self.root / self.board
        self.folder.mkdir(parents=True)
        self.enterContext(patch.object(donor, "ROOT", self.root))
        self.client = self.enterContext(TestClient(main.app))

    def get(self, route, **params):
        return self.client.get("/api/donor/inspect/" + route, params={"board": self.board, **params})

    def test_files_lists_board_relative_names_and_ignores_symlinks(self):
        (self.folder / "nested").mkdir()
        (self.folder / "nested/Board.BRD").touch()
        (self.folder / "Schematics.pdf").touch()
        (self.folder / ".hidden.pdf").touch()
        (self.folder / "notes.txt").touch()
        (self.root / "outside.pdf").touch()
        (self.folder / "link.pdf").symlink_to(self.root / "outside.pdf")
        (self.folder / "linked folder").symlink_to(self.root, target_is_directory=True)
        response = self.get("files")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"boardviews": ["nested/Board.BRD"], "pdfs": ["Schematics.pdf"]})

    def test_brd2_returns_logical_net_names_and_pad_sides(self):
        (self.folder / "board.brd").write_bytes(b"\r\r\n".join([
            b"200", b"BRDOUT: 3 100 50", b"0 0", b"100 0", b"100 50", b"",
            b"NETS: 2", b"1 +VIN", b"2 ", b"PARTS: 2",
            b"U1 10 10 30 20 0 1", b"J2 40 17 30 30 2 2", b"PINS: 3",
            b"10 10 1 1", b"20 20 2 0", b"35 21 1 2", b"NAILS: 0", b"",
        ]))
        response = self.get("board", file="board.brd")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {
            "format": "brd2", "outline": [[0, 0], [100, 0], [100, 50]], "pads": [
                {"x": 10, "y": 10, "ref": "U1", "pin": "1", "ordinalFirst": True, "net": "+VIN", "netId": 1, "side": "top"},
                {"x": 20, "y": 30, "ref": "U1", "pin": "2", "ordinalFirst": False, "net": None, "netId": 2, "side": "both"},
                {"x": 35, "y": 29, "ref": "J2", "pin": "1", "ordinalFirst": True, "net": "+VIN", "netId": 1, "side": "bottom"},
            ],
            "components": [
                {"ref": "U1", "side": "top", "bounds": [10, 10, 30, 20], "inferred": False},
                {"ref": "J2", "side": "bottom", "bounds": [30, 20, 40, 33], "inferred": False},
            ],
        })

    def test_pdf_is_served_inline_with_the_original_bytes(self):
        data = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"
        name = "bench é schematics.PDF"
        (self.folder / name).write_bytes(data)
        response = self.get("pdf", file=name)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["content-type"], "application/pdf")
        self.assertEqual(response.headers["content-disposition"],
                         "inline; filename*=UTF-8''bench%20%C3%A9%20schematics.PDF")
        self.assertEqual(response.content, data)

    def test_pdf_refuses_non_pdf_content(self):
        (self.folder / "not.pdf").write_bytes(b"<html>not a PDF</html>")
        response = self.get("pdf", file="not.pdf")
        self.assertEqual(response.status_code, 415, response.text)
        self.assertIn("PDF", response.json()["detail"])

    def test_test_link_uses_explicit_net_or_unambiguous_probe(self):
        (self.folder / "test.brd").write_text(
            "str_length:\n100\nvar_data:\n3 3 3 2\nFormat:\n0 0\n100 0\n100 50\n"
            "Pins1:\nU1 5 2\nJ2 10 3\nU3 0 3\nPins2:\n15 25 80 1 RESET\n30 12 81 1\n38 7 -99 2\n"
            "Nails:\n80 15 25 1 OTHER\n81 30 12 1 RESET\n"
        )
        response = self.get("board", file="test.brd")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"format": "test_link", "outline": [[0, 0], [100, 0], [100, 50]],
            "pads": [
                {"x": 15, "y": 25, "ref": "U1", "pin": "1", "ordinalFirst": True, "side": "top", "net": "RESET"},
                {"x": 30, "y": 12, "ref": "U1", "pin": "2", "ordinalFirst": False, "side": "top", "net": "RESET"},
                {"x": 38, "y": 7, "ref": "J2", "pin": "1", "ordinalFirst": True, "side": "bottom", "net": None},
            ],
            "components": [
                {"ref": "U1", "side": "top", "bounds": [15, 12, 30, 25], "inferred": True},
                {"ref": "J2", "side": "bottom", "bounds": [38, 7, 38, 7], "inferred": True},
                {"ref": "U3", "side": "both", "bounds": None, "inferred": True},
            ],
            "yUp": True,
        })

    def test_unknown_and_sparse_zero_content_are_not_parsed(self):
        (self.folder / "binary.brd").write_bytes(b"\xff\x01\xfe" * 10)
        (self.folder / "placeholder.brd").write_bytes(bytes(512))
        (self.folder / "unknown.cad").touch()
        for file in ("binary.brd", "unknown.cad", "placeholder.brd"):
            with self.subTest(file=file):
                response = self.get("board", file=file)
                self.assertEqual(response.status_code, 415, response.text)
                self.assertIsInstance(response.json()["detail"], str)

    def test_malformed_brd_is_not_partially_returned(self):
        (self.folder / "bad.brd").write_text("BRDOUT: 0 100 50\nNETS: 0\nPARTS: 0\nPINS: 1\n1 2 0 1\n")
        response = self.get("board", file="bad.brd")
        self.assertEqual(response.status_code, 422, response.text)

    def test_oversized_files_and_declared_sections_are_refused(self):
        with (self.folder / "large.brd").open("wb") as stream:
            stream.truncate(8 * 1024 * 1024 + 1)
        with (self.folder / "large.pdf").open("wb") as stream:
            stream.truncate(64 * 1024 * 1024 + 1)
        (self.folder / "count.brd").write_text("BRDOUT: 0 10 10\nNETS: 9999999\n")
        for route, file in (("board", "large.brd"), ("board", "count.brd"), ("pdf", "large.pdf")):
            with self.subTest(file=file):
                response = self.get(route, file=file)
                self.assertEqual(response.status_code, 413, response.text)

    def test_pdf_listing_does_not_advertise_unrequestable_paths(self):
        directory = self.folder
        for char in "12345":
            directory /= char * 220
        directory.mkdir(parents=True)
        (directory / "valid-name.pdf").touch()
        response = self.get("files")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["pdfs"], [])

    def test_directory_listing_rejects_overflow_instead_of_truncating(self):
        with patch.object(donor_inspect, "_MAX_ENTRIES", 2):
            for name in ("a.pdf", "b.brd", "notes.txt"):
                (self.folder / name).touch()
            response = self.get("files")
        self.assertEqual(response.status_code, 413, response.text)

    def test_invalid_paths_are_refused(self):
        for file in ("../secret.pdf", "/tmp/secret.pdf", "sub/../secret.pdf", "a\\b.pdf", "a\x00.pdf", "a//b.pdf"):
            with self.subTest(file=file):
                self.assertEqual(self.get("pdf", file=file).status_code, 400)
        for board in ("Macbooks/../example donor", "/Macbooks/example donor", "Laptops//example donor"):
            with self.subTest(board=board):
                self.assertEqual(self.get("files", board=board).status_code, 400)

    def test_neither_board_nor_file_symlinks_can_be_opened(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "secret.pdf").write_bytes(b"%PDF-1.4")
        (self.root / "Macbooks/alias").symlink_to(outside, target_is_directory=True)
        (self.root / "Laptops").symlink_to(self.root / "Macbooks", target_is_directory=True)
        (self.folder / "dirlink").symlink_to(outside, target_is_directory=True)
        (self.folder / "filelink.pdf").symlink_to(outside / "secret.pdf")
        for board in ("Macbooks/alias", "Laptops/example donor", "Macbooks/missing"):
            with self.subTest(board=board):
                self.assertEqual(self.get("files", board=board).status_code, 404)
        for file in ("filelink.pdf", "dirlink/secret.pdf", "missing.pdf"):
            with self.subTest(file=file):
                self.assertEqual(self.get("pdf", file=file).status_code, 404)


@unittest.skipUnless(os.getenv("DONOR_INSPECT_REAL_ROOT"), "requires existing read-only board files")
class DonorInspectRealFileTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(os.environ["DONOR_INSPECT_REAL_ROOT"])
        self.enterContext(patch.object(donor, "ROOT", self.root))
        self.client = self.enterContext(TestClient(main.app))

    def get(self, route, **params):
        return self.client.get("/api/donor/inspect/" + route, params=params)

    def test_acer_poseidon_donor_preserves_source_corners_and_pad_order(self):
        board = "Laptops/Acer Aspire VN7-571 Poseidon 14204 840M - DONOR"
        file = "Acer VN7-571G WISTRON Hades 840M 14205-1.brd"
        response = self.get("board", board=board, file=file)
        self.assertEqual(response.status_code, 200, response.text[:500])
        data = response.json()
        self.assertEqual(data["format"], "brd2")
        self.assertEqual(data["outline"], [[0, 0], [9569, 0], [9569, 6586], [0, 6586], [0, 0]])
        self.assertNotIn("cutouts", data)
        self.assertEqual(len(data["components"]), 1757)
        self.assertEqual(len(data["pads"]), 7887)
        self.assertEqual(sum(pad["ordinalFirst"] for pad in data["pads"]), 1757)
        components = {c["ref"]: c for c in data["components"]}
        self.assertEqual(components["EU3404"], {
            "ref": "EU3404", "side": "bottom", "bounds": [8390, 2483, 8428, 2561], "inferred": False,
        })
        self.assertEqual(components["PU4201"], {
            "ref": "PU4201", "side": "top", "bounds": [8326, 4830, 8402, 4963], "inferred": False,
        })
        self.assertEqual(components["D2601"]["bounds"], [1024, 3622, 1114, 3622])
        self.assertEqual(data["pads"][0], {
            "ref": "EU3404", "pin": "1", "ordinalFirst": True, "x": 8428, "y": 2483,
            "net": "USB_CON_PN3", "netId": 729, "side": "bottom",
        })

    def test_hp_omen_same_net_membership_matches_plain_boardview(self):
        board, file = "Laptops/HP Omen 15-ek0049 DA0G3EMBCD0", "DA0G3EMBCD0 G3EA.brd"
        files = self.get("files", board=board)
        self.assertEqual(files.status_code, 200, files.text)
        self.assertIn(file, files.json()["boardviews"])
        response = self.get("board", board=board, file=file)
        self.assertEqual(response.status_code, 200, response.text[:500])
        data = response.json()
        self.assertEqual(len(data["outline"]), 5)
        self.assertEqual(len(data["pads"]), 17137)
        self.assertEqual({(p["ref"], p["pin"]) for p in data["pads"] if p["net"] == "GPU_SW5"}, {
            ("PR10003", "1"), ("PL10000", "1"), ("PC10006", "2"), ("PU10000", "2"), ("PU10000", "3"), ("PU10000", "4"),
        })

    def test_msi_board_bottom_position_and_net_match(self):
        board, file = "Laptops/MSI Pulse 15 B13V MS-15851 GN21-X6-A1", "MS-15851.brd"
        response = self.get("board", board=board, file=file)
        self.assertEqual(response.status_code, 200, response.text[:500])
        self.assertEqual(len(response.json()["pads"]), 5)
        self.assertEqual(response.json()["pads"][0], {
            "ref": "U11", "pin": "1", "ordinalFirst": True, "x": 443, "y": 4742,
            "net": "U11_OUT", "netId": 2, "side": "bottom",
        })

    def test_macbook_schematic_streams_but_unsupported_boardview_does_not(self):
        board = "Macbooks/A2918 820-02757"
        files = self.get("files", board=board)
        self.assertEqual(files.status_code, 200, files.text)
        self.assertIn("820-02757.pdf", files.json()["pdfs"])
        self.assertIn("820-02757.brd", files.json()["boardviews"])
        pdf = self.get("pdf", board=board, file="820-02757.pdf")
        self.assertEqual(pdf.status_code, 200)
        self.assertEqual(pdf.content, (self.root / board / "820-02757.pdf").read_bytes())
        response = self.get("board", board=board, file="820-02757.brd")
        self.assertEqual(response.status_code, 415, response.text)


class BoardviewFormatTest(unittest.TestCase):
    TL = ("str_length:\n100\nvar_data:\n3 1 2 0 9 9\nFormat:\n0 0\n100 0\n100 50\n"
          "Parts:\nU1 5 2\nPins:\n15 25 -99 1 VCC\n30 12 -99 1 GND\n")

    def test_obfuscated_test_link_brd_is_decoded(self):
        from app import donor_brd
        enc = {v: k for k, v in enumerate(donor_brd._DEC_BRD)}
        raw = bytes(enc[c] if c not in (10, 13, 0) else c for c in self.TL.encode())
        self.assertEqual(raw[:4], donor_brd._BRD_SIG)
        d = donor_brd.parse(raw)
        self.assertEqual(d["format"], "test_link")
        self.assertEqual([p["net"] for p in d["pads"]], ["VCC", "GND"])

    def test_bdv_asc_is_decoded_with_pin_names_in_mils(self):
        from app import donor_brd
        text = ("<<format.asc>>\n X Y Radius\n 0.000 0.000 0.000\n 1.000 0.000 0.000\n 1.000 0.500 0.000\n"
                "<<pins.asc>>\nPart U2 (T)\n 1 A1 0.1000 0.2000 1 VCC 5\n 2 A2 0.1500 0.2000 1 GND\n")
        raw, key = bytearray(), 160
        for line in text.split("\n"):
            raw += bytes((key - c) & 0xFF for c in line.encode()) + b"\r\n"; key += 1
        d = donor_brd.parse(bytes(raw))
        self.assertEqual(d["format"], "bdv")
        self.assertEqual(d["outline"][1], [1000.0, 0.0])
        self.assertEqual([(p["pin"], p["name"], p["x"], p["net"], p["pin1"]) for p in d["pads"]],
                         [("1", "A1", 100.0, "VCC", True), ("2", "A2", 150.0, "GND", False)])

    def test_bvr3_keeps_real_pin_numbers_radius_and_mfg(self):
        from app import donor_brd
        raw = ("BVRAW_FORMAT_3\r\nPART_NAME C1\r\n PART_SIDE B\r\n PART_MOUNT SMD\r\n PART_MFGCODE 10UF 0402\r\n"
               " PIN_ID C1-2\r\n PIN_NUMBER 2\r\n PIN_NAME 2\r\n PIN_SIDE B\r\n PIN_ORIGIN 20 10\r\n PIN_RADIUS 7.5\r\n PIN_NET GND\r\n PIN_END\r\n"
               " PIN_ID C1-1\r\n PIN_NUMBER 1\r\n PIN_NAME 1\r\n PIN_SIDE B\r\n PIN_ORIGIN 0 10\r\n PIN_RADIUS 7.5\r\n PIN_NET VCC\r\n PIN_END\r\n"
               "PART_END\r\nOUTLINE_SEGMENTED 0 0 100 0 100 0 100 50\r\n").encode()
        d = donor_brd.parse(raw)
        self.assertEqual(d["format"], "bvr3")
        self.assertEqual([(p["pin"], p["pin1"], p["side"]) for p in d["pads"]], [("2", False, "bottom"), ("1", True, "bottom")])
        self.assertEqual(d["components"][0]["mfg"], "10UF 0402")
        self.assertEqual(d["components"][0]["bounds"], [-7.5, 2.5, 27.5, 17.5])
        self.assertEqual(d["segments"], [[0, 0, 100, 0], [100, 0, 100, 50]])

