from io import BytesIO
from base64 import b64encode
from hashlib import sha256
from zipfile import ZipFile

import fitz
from openpyxl import Workbook, load_workbook
from openpyxl.drawing.image import Image as WorkbookImage
from PIL import Image
import pytest

from catalog_pipeline.self_service_files import FLOORS, read_catalogue, write_template


def test_tiles_export_embeds_photo_off_the_importable_products_sheet():
    reference = "data:image/png;base64," + b64encode(_png("blue")).decode()
    workbook = load_workbook(BytesIO(write_template("ground-floor", "sync", [
        {"sku": "001", "name": "BOOST PEARL CEMENTO", "mrp": 85, "hero_image_url": reference},
        {"sku": "002", "name": "HOLDS RATE"},
    ], include_photos=True)))
    assert not workbook["Products"]._images
    sheet = workbook["Product Photos"]
    assert sheet["A2"].value == "001"
    assert len(sheet._images) == 1
    anchor = sheet._images[0].anchor._from
    assert (anchor.col, anchor.row) == (2, 1)


def test_price_export_round_trips_articles_and_blank_new_mrp(tmp_path):
    path = tmp_path / "price.xlsx"
    path.write_bytes(write_template("first-floor", "prices", [
        {"sku": "000125A", "name": "Basin Mixer", "mrp": 11_350},
        {"sku": "=Literal-article", "name": "+Literal name", "mrp": 12_070},
    ]))
    book = load_workbook(path)
    sheet = book["Price Updates"]
    assert sheet["A2"].number_format == "@"
    assert sheet["A3"].data_type == sheet["B3"].data_type == "s"
    assert not sheet["D2"].value
    sheet["D2"] = "₹12,500"
    sheet.append([41, "Numeric supplier article", None, 125_000])
    sheet["A4"].number_format = "000000"
    sheet.append(["FORMULA", "Calculated", 12.0, "=C5+12"])
    sheet.append(["LARGE", "Bad numeric", 12.0, "-1,200"])
    sheet.append(["UNCERTAIN", "Blank price without reference", None, None])
    book.active = book["Instructions"]
    book.save(path)
    book.close()

    source = read_catalogue(path, floor_id="first-floor", operation="prices")
    assert source.rows[:3] == [
        {"row": 2, "sheet": "Price Updates", "sku": "000125A", "fields": {"current_mrp": 11_350, "new_mrp": 12_500}, "errors": [], "image_hashes": []},
        {"row": 3, "sheet": "Price Updates", "sku": "=Literal-article", "fields": {"current_mrp": 12_070}, "errors": [], "image_hashes": []},
        {"row": 4, "sheet": "Price Updates", "sku": "000041", "fields": {"new_mrp": 125_000}, "errors": [], "image_hashes": []},
    ]
    assert "formula" in source.rows[3]["errors"][0]
    assert "non-negative" in source.rows[4]["errors"][0]
    assert source.rows[5]["fields"] == {} and source.rows[5]["errors"] == []
    assert not source.images


def test_csv_price_only_validates_department_and_never_maps_offer(tmp_path):
    path = tmp_path / "source.csv"
    path.write_text(
        "Article No.,Brand,Department,MRP,Offer Price,Other Vendor Notes\n"
        '000140,Biana,Sanitary,"₹1,25,000",1,sales notes\n'
        "000150,Other,Kitchen,125,100,other note\n",
        encoding="utf-8-sig",
    )
    source = read_catalogue(path, floor_id="first-floor", operation="prices", brand="BIANA")
    good, bad = source.rows
    assert good["sku"] == "000140"
    assert good["fields"] == {"new_mrp": 125_000}
    assert not good["errors"]
    assert bad["row"] == 3
    assert bad["errors"] == [
        "Brand: Does not match the selected brand.",
        "Department: Does not match the selected department.",
    ]


def test_xlsx_deduplicates_embedded_images_and_ignores_other_sheets(tmp_path):
    path = tmp_path / "embedded.xlsx"
    book = Workbook()
    selected = book.active
    selected.title = "Import"
    selected.append(["Article No.", "Product Name", "Category", "MRP", "Product Image", "Dimension Diagram"])
    selected.append(["001A", "Mixer", "Mixer", 400])
    selected.append([None])
    selected.append(["002A", "Shower", "Shower", 500])
    book.create_sheet("Ignored").append(["Unsupported worksheet"])
    photo = _png("blue")
    selected.add_image(WorkbookImage(BytesIO(photo)), "E2")
    selected.add_image(WorkbookImage(BytesIO(photo)), "E4")
    selected.add_image(WorkbookImage(BytesIO(_png("red"))), "F2")
    book.save(path)

    result = read_catalogue(path, floor_id="first-floor", operation="add", sheet="Import")
    first, second = result.rows
    assert (first["row"], second["row"]) == (2, 4)
    assert not first["errors"] and not second["errors"]
    assert len(result.images) == 2
    assert first["image_hashes"][0] == second["image_hashes"][0]
    assert first["image_roles"] == {first["image_hashes"][1]: "dimension"}
    assert result.images[second["image_hashes"][0]].mime == "image/png"


def test_grohe_mrp_workbook_reads_swapped_headings_and_excel_cell_images(tmp_path):
    source = BytesIO()
    book = Workbook()
    sheet = book.active
    sheet.title = " HAND SHOWER"
    sheet.append([" HAND SHOWER"])
    sheet.append(["Sr.\nNo.", "Finish", "Must Buy  Concealed ", "Article\nNo.", "Product Discription", "Product Image", "MRP"])
    sheet.append([1, "Chrome", "Must Buy | Concealed | 29025002 Must Buy | Cover Plates | 106067BM00/106067BN00", "00001A", "#VALUE!", "Hand Shower", 3200])
    sheet.append([2, "Chrome", "Must Buy | Concealed | 45984001 Upgrades | 48462000", "00002A", "#VALUE!", "Round Shower", 4200])
    sheet.append(["TOTAL"])
    book.save(source)

    workbook_ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    rich_ns = "http://schemas.microsoft.com/office/spreadsheetml/2017/richdata"
    rel_ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    package_rel_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
    pictures = {"image1.png": _png("red"), "image2.png": _png("blue")}
    path = tmp_path / "grohe.xlsx"
    with ZipFile(source) as original, ZipFile(path, "w") as updated:
        for member in original.namelist():
            data = original.read(member)
            if member == "xl/worksheets/sheet1.xml":
                data = data.replace(b'r="E3" t="e"', b'r="E3" t="e" vm="2"')
                data = data.replace(b'r="E4" t="e"', b'r="E4" t="e" vm="1"')
            updated.writestr(member, data)
        updated.writestr("xl/metadata.xml", f"""
            <metadata xmlns="{workbook_ns}" xmlns:rv="{rich_ns}">
              <metadataTypes><metadataType name="XLRICHVALUE"/></metadataTypes>
              <futureMetadata name="XLRICHVALUE">
                <bk><extLst><ext><rv:rvb i="1"/></ext></extLst></bk>
                <bk><extLst><ext><rv:rvb i="0"/></ext></extLst></bk>
              </futureMetadata>
              <valueMetadata><bk><rc t="1" v="0"/></bk><bk><rc t="1" v="1"/></bk></valueMetadata>
            </metadata>
        """)
        updated.writestr("xl/richData/rdrichvaluestructure.xml", f"""
            <rvStructures xmlns="{rich_ns}">
              <s t="_localImage"><k n="CalcOrigin"/><k n="_rvRel:LocalImageIdentifier"/></s>
            </rvStructures>
        """)
        updated.writestr("xl/richData/rdrichvalue.xml", f"""
            <rvData xmlns="{rich_ns}"><rv s="0"><v>5</v><v>1</v></rv><rv s="0"><v>5</v><v>0</v></rv></rvData>
        """)
        updated.writestr("xl/richData/richValueRel.xml", f"""
            <richValueRels xmlns="http://schemas.microsoft.com/office/spreadsheetml/2022/richvaluerel" xmlns:r="{rel_ns}">
              <rel r:id="rId17"/><rel r:id="rId23"/>
            </richValueRels>
        """)
        updated.writestr("xl/richData/_rels/richValueRel.xml.rels", f"""
            <Relationships xmlns="{package_rel_ns}">
              <Relationship Id="rId23" Type="{rel_ns}/image" Target="../media/image2.png"/>
              <Relationship Id="rId17" Type="{rel_ns}/image" Target="../media/image1.png"/>
            </Relationships>
        """)
        for filename, picture in pictures.items():
            updated.writestr(f"xl/media/{filename}", picture)

    result = read_catalogue(path, floor_id="first-floor", operation="add", brand="Grohe")

    first, second = result.rows
    assert first["reviewed_source"] == "grohe_mrp_2026_27"
    assert first["sku"] == "00001A"
    assert first["fields"] == {
        "finish": "Chrome", "name": "Hand Shower", "mrp": 3200, "category": "HAND SHOWER",
        "must_buy_skus": ["29025002", "106067BM00", "106067BN00"],
        "must_buy_groups": [
            {"label": "Concealed", "skus": ["29025002"]},
            {"label": "Cover Plates", "skus": ["106067BM00", "106067BN00"]},
        ],
    }
    assert not first["errors"] and not second["errors"]
    assert first["image_hashes"] == [sha256(pictures["image2.png"]).hexdigest()]
    assert second["image_hashes"] == [sha256(pictures["image1.png"]).hexdigest()]
    assert second["fields"]["must_buy_skus"] == ["45984001"]
    assert second["fields"]["specs"]["supplier_accessory_skus"] == ["48462000"]


def _png(colour):
    result = BytesIO()
    Image.new("RGB", (320, 320), colour).save(result, "PNG")
    return result.getvalue()


def test_granoland_reviewed_source_keeps_names_shared_art_and_unconfirmed_rate(tmp_path):
    path = tmp_path / "granoland.xlsx"
    book = Workbook()
    sheet = book.active
    sheet.title = "Sheet1"
    sheet.append(["SR.", "PRODUCT NAME", "IMAGE", "PRODUCT SIZE", "FINISHES", "BOX IN PIS", "BOX SQFT", "RATE"])
    sheet.append([1, "ELEGANZA SKY ", None, "600X1200", "MATT", 2, 15.5, "85 PER SQFT"])
    sheet.append([51, "RIGATO MOCHA STONA", None, "600X1200", "MATT", 2, 15.5, "85P"])
    sheet.append([52, "FLOW UNRECOGNIZED", None, "600X1200", "MATT", 2, 15.5, "85"])
    art = _png("blue")
    for address in ("C2", "C3", "C4"):
        sheet.add_image(WorkbookImage(BytesIO(art)), address)
    book.save(path)

    result = read_catalogue(path, floor_id="ground-floor", operation="add", brand="GRANOLAND")
    confirmed, pending, invalid = result.rows
    assert confirmed["fields"]["name"] == "ELEGANZA SKY "
    assert confirmed["fields"]["collection"] == "Eleganza"
    assert confirmed["fields"]["size"] == "600 × 1200"
    assert confirmed["fields"]["finish"] == "MATT"
    assert confirmed["fields"]["price_status"] == "known"
    assert confirmed["fields"]["price"] == 85
    assert confirmed["fields"]["specs"] == {"price_unit": "sqft", "pcs_per_box": "2", "sqft_per_box": 15.5,
                                           "source_row": 2, "source_serial": "1", "source_rate": "85 PER SQFT", "needs_pricing": False}
    assert pending["fields"]["price_status"] == "unspecified"
    assert pending["fields"]["specs"]["price_unit"] is None
    assert pending["fields"]["specs"]["needs_pricing"] is True
    assert pending["fields"]["specs"]["source_rate"] == "85P"
    assert pending["fields"]["price"] == 0
    assert not confirmed["errors"] and not pending["errors"]
    assert "A valid supplier rate is required." in invalid["errors"]
    assert len(result.images) == 1 and confirmed["image_hashes"] == pending["image_hashes"]
    assert confirmed["sku"] != pending["sku"] and "serial 51" in result.warnings[0]
    with pytest.raises(ValueError, match="belongs to Ground Floor Tiles"):
        read_catalogue(path, floor_id="first-floor", operation="add", brand="GRANOLAND")


def test_tiles_use_effective_department_specs_and_validate_measurements(tmp_path):
    path = tmp_path / "tiles.csv"
    path.write_text(
        "Article No.,Product Name,Category,MRP,Size,Price Unit,Pieces per Box,Square Feet per Box,Rate per Square Foot\n"
        "009A,White,Porcelain,425,600x600,Per Sqft,4,15.5,400\n"
        "012B,Black,Porcelain,475,600x600,Sqft,0,15.5,\n"
        "012C,Blue,Porcelain,475,600x600,Sqft,,,\n"
        "012D,Red,Porcelain,475,600x600,Sqft,4,,\n"
    )
    result = read_catalogue(path, floor_id="ground-floor", operation="add")
    assert result.rows[0]["fields"] == {
        "name": "White", "category": "Porcelain", "mrp": 425, "size": "600x600",
        "specs": {"price_unit": "sqft", "pcs_per_box": "4", "sqft_per_box": 15.5, "rate_per_sqft": 400},
    }
    assert not result.rows[0]["errors"]
    assert "Pieces per Box: Enter a positive whole number." in result.rows[1]["errors"]
    assert not result.rows[2]["errors"]
    assert "Square Feet per Box is required" in " ".join(result.rows[3]["errors"])
    other = read_catalogue(path, floor_id="third-floor", operation="add")
    assert "This field is available on the Tiles template only" in " ".join(other.rows[0]["errors"])
    for floor in FLOORS:
        workbook = load_workbook(BytesIO(write_template(floor, "add")))
        tile_header = any(cell.value == "Price Unit" for cell in workbook["Products"][1])
        assert tile_header == (floor == "ground-floor")
        instructions = [cell.value for cell in workbook["Instructions"]["A"]]
        assert ("For direct Sqft pricing, leave both box fields blank." in instructions) == tile_header
        workbook.close()


def test_mixed_brand_tiles_preserve_row_anchor_and_rate_unit_without_packaging(tmp_path):
    path = tmp_path / "tiles.xlsx"
    book = Workbook()
    sheet = book.active
    sheet.append(["SR.", "NAME", "IMAGE", "SIZE", "RATE PER PCS", "COMPANY NAME"])
    sheet.append([1, "A", None, "600X600", " 220 PER SQFT", "BR"])
    sheet.append([2, "B", None, "150X150", "180 PER PCS", "SANIT DESIGN"])
    sheet.append([3, "C", None, "600X600", "180", "BR"])
    sheet.add_image(WorkbookImage(BytesIO(_png("blue"))), "C2")
    sheet.add_image(WorkbookImage(BytesIO(_png("red"))), "C3")
    book.save(path)

    br = read_catalogue(path, floor_id="ground-floor", brand="B.R.", operation="sync")
    sanit = read_catalogue(path, floor_id="ground-floor", brand="SANIT", operation="sync")
    a, c = br.rows
    b, = sanit.rows
    assert [a["row"], b["row"], c["row"]] == [2, 3, 4]
    assert a["sku"] == "BR-A-600X600"
    assert a["fields"] == {"name": "A", "category": "Tiles", "size": "600X600", "mrp": 220,
                           "price": 220, "specs": {"price_unit": "sqft", "rate_per_sqft": 220}}
    assert b["fields"]["specs"] == {"price_unit": "piece"}
    assert len(a["image_hashes"]) == len(b["image_hashes"]) == 1
    assert a["image_hashes"] != b["image_hashes"]
    assert not a["errors"] and not b["errors"]
    assert "explicit PCS or SQFT" in c["errors"][0] and "one image" in c["errors"][1]


def test_pdf_printed_and_physical_ranges_are_distinct(tmp_path):
    path = tmp_path / "supplier.pdf"
    with fitz.open() as document:
        for index, sku in enumerate(("001", "002", "003")):
            page = document.new_page()
            page.insert_text((80, 80), f"Article No. MRP\n{sku} {9_000 + index}")
        document.set_page_labels([{"startpage": 0, "style": "D", "firstpagenum": 404}])
        document.save(path)
    selected = read_catalogue(path, floor_id="first-floor", operation="prices", printed_pages=(405, 405))
    assert [(row["row"], row["sku"], row["fields"]["new_mrp"]) for row in selected.rows] == [(2, "002", 9001)]
    first = read_catalogue(path, floor_id="first-floor", operation="prices", physical_pages=(1, 1))
    assert first.rows[0]["sku"] == "001"
    with pytest.raises(ValueError, match="mapped uniquely"):
        read_catalogue(path, floor_id="first-floor", operation="prices", printed_pages=(1, 1))
    with pytest.raises(ValueError, match="either physical or printed"):
        read_catalogue(path, floor_id="first-floor", operation="prices", physical_pages=(1, 1), printed_pages=(404, 404))


def test_pdf_printed_footer_requires_unique_evidence(tmp_path):
    path = tmp_path / "printed.pdf"
    with fitz.open() as document:
        for footer in (405, 405, 406):
            page = document.new_page()
            page.insert_text((80, 80), "Article No. MRP\n00A 295")
            page.insert_text((80, page.rect.height - 30), str(footer))
        document.save(path)
    selected = read_catalogue(path, floor_id="first-floor", operation="prices", printed_pages=(406, 406))
    assert selected.rows[0]["row"] == 3
    with pytest.raises(ValueError, match="mapped uniquely"):
        read_catalogue(path, floor_id="first-floor", operation="prices", printed_pages=(405, 405))


def test_supplier_mapping_supports_multiple_sheets_merged_names_and_partial_rows(tmp_path):
    path = tmp_path / "reordered.xlsx"
    book = Workbook()
    first = book.active
    first.title = "Smaller sizes"
    first.append(["Supplier catalogue"])
    first.merge_cells("A1:G1")
    first.append([None])
    first.append(["Surface", "Net Area", "Our Price", "Supplier Label", "Product Size", "PCS/BOX", "Brand"])
    first.append(["Matte", 15.5, 250, "Travertine", "600X1200", 2, "Supplier"])
    first.append(["Satin", 15.5, 220, None, "600X1200", 2])
    first.append(["Polished", 15.5, "unknown", "Travertine", "600X1200", 2, "Other brand"])
    first.merge_cells("D4:D5")
    first.merge_cells("G4:G5")
    second = book.create_sheet("Larger sizes")
    second.append(["Name", "Size", "Finishes", "Price", "Box in PIS", "Box SQFT"])
    second.append(["Travertine", "1200X2400", "Matte", "360 per SQFT", 1, 31])
    book.save(path)

    baseline = read_catalogue(path, floor_id="ground-floor", operation="sync", brand="Supplier")
    assert [mapping["row"] for mapping in baseline.mappings] == [3, 1]
    assert baseline.mappings[0]["recognized"] is False
    assert len(baseline.rows) == 1

    options = {"floor_id": "ground-floor", "operation": "sync", "brand": "Supplier", "price_unit": "sqft",
               "columns": {"Net Area": "sqft_per_box", "Our Price": "price", "Supplier Label": "name"}}
    mapped = read_catalogue(path, **options)
    assert [row["row"] for row in mapped.rows] == [4, 5, 6, 2]
    assert [row["fields"]["name"] for row in mapped.rows] == ["Travertine"] * 4
    first, second, rejected, last = mapped.rows
    assert not first["errors"] and not second["errors"] and not last["errors"]
    assert first["fields"]["specs"]["sqft_per_box"] == 15.5
    assert [first["fields"]["price"], second["fields"]["price"], last["fields"]["price"]] == [250, 220, 360]
    assert first["sku"] != second["sku"]
    assert len(rejected["errors"]) == 2
    assert [row["sku"] for row in read_catalogue(path, **options).rows] == [row["sku"] for row in mapped.rows]


def test_export_distinguishes_chemical_rate_mrp_offer_and_package(tmp_path):
    path = tmp_path / "chemical.xlsx"
    path.write_bytes(write_template("ground-floor", "sync", [{
        "sku": "FIXTURE-25BAG", "name": "Fixture adhesive", "category": "TILES CHEMICALS",
        "price": 800, "specs": {"product_type": "tiles_chemicals", "price_unit": "bag", "offer_rate": 760,
                                "package_weight_kg": 25, "packaging_unit": "Bag", "minimum_purchase_quantity": 225,
                                "usage_notes": "Approved for floors and walls."},
    }]))
    row, = read_catalogue(path, floor_id="ground-floor", operation="sync").rows
    assert not row["errors"]
    fields = row["fields"]
    assert fields["price"] == 800 and "mrp" not in fields
    assert fields["specs"]["offer_rate"] == 760
    assert fields["specs"]["package_weight_kg"] == 25
    assert fields["specs"]["minimum_purchase_quantity"] == 225
    assert fields["specs"]["usage_notes"] == "Approved for floors and walls."
