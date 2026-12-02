#!/usr/bin/env python3
"""
Comic archive inspection, embedded metadata extraction, cover generation, and page extraction.
Supports CBR (RAR/RAR5), CBZ (ZIP), CB7 (7-Zip), CBT (TAR/GZ/BZ2/XZ), PDF, and EPUB.
Reads ComicInfo.xml, CoMet.xml, ComicBookInfo (ZIP JSON comment), EPUB OPF, and PDF info.
"""

import argparse
from collections import OrderedDict
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from PIL import Image, ImageOps

try:
    import libarchive
except ImportError:
    libarchive = None

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif"}
SKIP_PATH_PARTS = {"__MACOSX"}

MANGA_PUBLISHERS = {
    "kodansha", "shueisha", "shogakukan", "viz", "viz media", "ivrea", "editorial ivrea",
    "panini manga", "norma manga", "yen press", "seven seas", "square enix", "hakusensha",
    "kadokawa", "akita shoten", "tokyopop", "glénat manga", "milky way", "kurokawa",
}
SUPERHERO_PUBLISHERS = {
    "marvel", "marvel comics", "dc", "dc comics", "valiant", "wildstorm", "milestone",
    "amalgam", "top cow", "dynamite", "dynamite entertainment",
}
EUROPEAN_PUBLISHERS = {
    "casterman", "dargaud", "dupuis", "lombard", "le lombard", "les humanoides",
    "les humanoïdes associés", "glénat", "glenat", "delcourt", "soleil", "futuropolis",
    "ankama", "l'association", "norma editorial", "planeta cómic",
}
ARGENTINE_PUBLISHERS = {
    "hora cero", "editorial frontera", "frontera", "columba", "editorial columba",
    "record", "ediciones record", "ediciones de la flor", "fierro", "ovni press",
    "utopía editorial", "loco rabia", "hotel de las ideas",
}


def natural_key(text: str):
    parts = re.split(r"(\d+)", text.lower())
    return [int(p) if p.isdigit() else p for p in parts]


def is_valid_image_entry(name: str) -> bool:
    if not name or name.endswith("/"):
        return False
    norm = name.replace("\\", "/")
    parts = [p for p in norm.split("/") if p]
    if not parts:
        return False
    if any(p in SKIP_PATH_PARTS for p in parts):
        return False
    base = parts[-1]
    if base.startswith(".") or base.startswith("._"):
        return False
    if base.lower() in {"thumbs.db", "desktop.ini"}:
        return False
    ext = os.path.splitext(base)[1].lower()
    return ext in IMAGE_EXTS


def detect_magic(file_path: str, original_ext: str = "") -> str:
    with open(file_path, "rb") as f:
        head = f.read(64)
    if head.startswith(b"%PDF-"):
        return "pdf"
    if head.startswith(b"Rar!\x1a\x07\x01\x00") or head.startswith(b"Rar!\x1a\x07\x00"):
        return "rar"
    if head.startswith(b"7z\xbc\xaf\x27\x1c"):
        return "7z"
    if head.startswith(b"PK\x03\x04") or head.startswith(b"PK\x05\x06") or head.startswith(b"PK\x07\x08"):
        ext = (original_ext or Path(file_path).suffix).lower()
        if ext == ".epub" or b"application/epub+zip" in head:
            return "epub"
        return "zip"
    if head.startswith(b"\x1f\x8b") or head.startswith(b"BZh") or head.startswith(b"\xfd7zXZ\x00"):
        return "tar"
    try:
        with open(file_path, "rb") as f:
            f.seek(257)
            if f.read(5) == b"ustar":
                return "tar"
    except OSError:
        pass
    return "unknown"


def format_label(container: str, original_ext: str) -> str:
    ext = original_ext.lower().lstrip(".")
    if ext in {"cbr", "cbz", "cb7", "cbt", "pdf", "epub"}:
        return ext.upper()
    mapping = {
        "rar": "CBR",
        "zip": "CBZ",
        "7z": "CB7",
        "tar": "CBT",
        "pdf": "PDF",
        "epub": "EPUB",
    }
    return mapping.get(container, "COMIC")


def infer_comic_type(meta: dict) -> str:
    """Derive a clean category/type from embedded metadata fields."""
    raw_type = (meta.get("comicType") or "").strip()
    if raw_type:
        low = raw_type.lower()
        if any(k in low for k in ("manga", "seinen", "shonen", "shounen", "shojo", "shoujo", "josei", "manhwa", "manhua")):
            return "Manga"
        if any(k in low for k in ("superhero", "superhéroe", "superheroes", "superhéroes")):
            return "Superhéroes"
        if any(k in low for k in ("graphic novel", "novela gráfica", "novela grafica", "tpb", "trade paperback", "omnibus", "hardcover")):
            return "Novela Gráfica"
        if any(k in low for k in ("bande dessin", "europeo", "european", "franco-belg")):
            return "Cómic Europeo"
        if any(k in low for k in ("argentin", "historieta")):
            return "Historieta Argentina"
        if any(k in low for k in ("sci-fi", "science fiction", "ciencia ficc", "fantasy", "fantas")):
            return "Sci-Fi / Fantasía"
        if any(k in low for k in ("horror", "terror")):
            return "Terror"
        if any(k in low for k in ("humor", "comedy", "comedia", "strip", "tira")):
            return "Humor / Tiras"
        if any(k in low for k in ("indie", "alternative", "underground")):
            return "Indie / Alternativo"
        # Keep the embedded format/genre capitalized nicely if descriptive (skip generic "Issue"/"Digital")
        if low not in {"issue", "series", "digital", "comic", "single issue", "limited series", "mini-series", "one-shot", "annual"}:
            return raw_type[:80]

    if meta.get("readingDirection") == "rtl":
        return "Manga"

    pub = (meta.get("publisher") or "").strip().lower()
    if pub in MANGA_PUBLISHERS:
        return "Manga"
    if pub in SUPERHERO_PUBLISHERS:
        return "Superhéroes"
    if pub in EUROPEAN_PUBLISHERS:
        return "Cómic Europeo"
    if pub in ARGENTINE_PUBLISHERS:
        return "Historieta Argentina"

    haystack = " ".join([
        " ".join(meta.get("tags") or []),
        meta.get("summary") or "",
    ]).lower()
    if any(k in haystack for k in ("manga", "seinen", "shonen", "shounen", "manhwa")):
        return "Manga"
    if any(k in haystack for k in ("superhero", "superhéroe", "superheroes", "superhéroes")):
        return "Superhéroes"
    if any(k in haystack for k in ("historieta argentina", "cómic argentino", "comic argentino")):
        return "Historieta Argentina"
    if any(k in haystack for k in ("bande dessin", "franco-belga", "cómic europeo", "comic europeo")):
        return "Cómic Europeo"
    if any(k in haystack for k in ("sci-fi", "science fiction", "ciencia ficción", "ciencia ficcion", "cyberpunk")):
        return "Sci-Fi / Fantasía"
    if any(k in haystack for k in ("horror", "terror")):
        return "Terror"
    if any(k in haystack for k in ("graphic novel", "novela gráfica", "novela grafica")):
        return "Novela Gráfica"

    return ""


def parse_comic_info_xml(raw_bytes: bytes) -> dict:
    meta = {}
    try:
        root = ET.fromstring(raw_bytes)
    except ET.ParseError:
        return meta

    def get_text(*tags):
        for tag in tags:
            for elem in root.iter():
                local = elem.tag.split("}")[-1]
                if local.lower() == tag.lower() and elem.text and elem.text.strip():
                    return elem.text.strip()
        return None

    title = get_text("Title")
    series = get_text("Series")
    number = get_text("Number")
    volume = get_text("Volume")
    writer = get_text("Writer")
    artist = get_text("Penciller", "Artist", "Inker", "CoverArtist")
    publisher = get_text("Publisher", "Imprint")
    year = get_text("Year")
    language = get_text("LanguageISO")
    summary = get_text("Summary", "Notes")
    tags_raw = get_text("Tags")
    genre_raw = get_text("Genre")
    manga = get_text("Manga")
    hero = get_text("MainCharacterOrTeam", "Characters", "Teams")
    story_arc = get_text("StoryArc")
    fmt_field = get_text("Format")

    if title:
        meta["title"] = title
    if series:
        meta["series"] = series
    if number:
        meta["issueNumber"] = number
    if volume:
        meta["volume"] = volume
    if writer:
        meta["writer"] = writer
    if artist:
        meta["artist"] = artist
    if publisher:
        meta["publisher"] = publisher
    if hero:
        meta["hero"] = hero.split(",")[0].strip()[:140]
    if story_arc:
        meta["storyArc"] = story_arc.split(",")[0].strip()[:180]
    if manga and manga.lower() in {"yes", "yesandrighttoleft"}:
        meta["readingDirection"] = "rtl"
        meta["comicType"] = "Manga"
    elif genre_raw:
        meta["comicType"] = genre_raw.split(",")[0].strip()[:80]
    elif fmt_field:
        meta["comicType"] = fmt_field.strip()[:80]

    if year and re.match(r"^\d{4}$", year):
        meta["year"] = int(year)
    if language:
        meta["language"] = language[:12]
    if summary:
        meta["summary"] = summary[:4000]

    combined_tags = []
    for raw in (genre_raw, tags_raw):
        if raw:
            combined_tags.extend(t.strip() for t in re.split(r"[,;/]", raw) if t.strip())
    if combined_tags:
        meta["tags"] = list(dict.fromkeys(combined_tags))[:16]

    return meta


def parse_comet_xml(raw_bytes: bytes) -> dict:
    """Parse CoMet.xml comic metadata standard."""
    meta = {}
    try:
        root = ET.fromstring(raw_bytes)
    except ET.ParseError:
        return meta

    def get_all(tag):
        vals = []
        for elem in root.iter():
            local = elem.tag.split("}")[-1].lower()
            if local == tag.lower() and elem.text and elem.text.strip():
                vals.append(elem.text.strip())
        return vals

    def first(*tags):
        for t in tags:
            vals = get_all(t)
            if vals:
                return vals[0]
        return None

    if first("title"):
        meta["title"] = first("title")
    if first("series"):
        meta["series"] = first("series")
    if first("issue"):
        meta["issueNumber"] = first("issue")
    if first("volume"):
        meta["volume"] = first("volume")
    if first("writer"):
        meta["writer"] = ", ".join(get_all("writer"))
    if first("penciller", "artist"):
        meta["artist"] = ", ".join(get_all("penciller") or get_all("artist"))
    if first("publisher"):
        meta["publisher"] = first("publisher")
    if first("character"):
        meta["hero"] = first("character")[:140]
    if first("description"):
        meta["summary"] = first("description")[:4000]
    if first("language"):
        meta["language"] = first("language")[:12]
    date_val = first("date")
    if date_val:
        m = re.search(r"(19\d\d|20\d\d)", date_val)
        if m:
            meta["year"] = int(m.group(1))
    genres = get_all("genre")
    if genres:
        meta["comicType"] = genres[0][:80]
        meta["tags"] = list(dict.fromkeys(genres))[:16]
    rdir = first("readingDirection")
    if rdir and rdir.lower() == "rtl":
        meta["readingDirection"] = "rtl"
    return meta


def parse_comicbookinfo_comment(comment_bytes: bytes) -> dict:
    """Parse ComicBookInfo/1.0 JSON stored in ZIP comment."""
    if not comment_bytes:
        return {}
    try:
        payload = json.loads(comment_bytes.decode("utf-8", errors="ignore"))
    except Exception:
        return {}
    cbi = payload.get("ComicBookInfo/1.0")
    if not isinstance(cbi, dict):
        return {}

    meta = {}
    if cbi.get("title"):
        meta["title"] = str(cbi["title"]).strip()
    if cbi.get("series"):
        meta["series"] = str(cbi["series"]).strip()
    if cbi.get("issue") is not None and str(cbi["issue"]).strip():
        meta["issueNumber"] = str(cbi["issue"]).strip()
    if cbi.get("volume") is not None and str(cbi["volume"]).strip():
        meta["volume"] = str(cbi["volume"]).strip()
    if cbi.get("publisher"):
        meta["publisher"] = str(cbi["publisher"]).strip()
    if cbi.get("publicationYear"):
        try:
            meta["year"] = int(cbi["publicationYear"])
        except (ValueError, TypeError):
            pass
    if cbi.get("comments"):
        meta["summary"] = str(cbi["comments"]).strip()[:4000]
    if cbi.get("language"):
        meta["language"] = str(cbi["language"]).strip()[:12]
    if cbi.get("genre"):
        meta["comicType"] = str(cbi["genre"]).strip()[:80]
    if isinstance(cbi.get("tags"), list):
        tags = [str(t).strip() for t in cbi["tags"] if str(t).strip()]
        if tags:
            meta["tags"] = list(dict.fromkeys(tags))[:16]

    writers = []
    artists = []
    for credit in cbi.get("credits") or []:
        if not isinstance(credit, dict):
            continue
        person = str(credit.get("person") or "").strip()
        role = str(credit.get("role") or "").strip().lower()
        if not person:
            continue
        if role in {"writer", "author", "script"}:
            writers.append(person)
        elif role in {"artist", "penciller", "penciler", "illustrator", "inker"}:
            artists.append(person)
    if writers:
        meta["writer"] = ", ".join(dict.fromkeys(writers))
    if artists:
        meta["artist"] = ", ".join(dict.fromkeys(artists))
    return meta


def extract_dominant_color(img: Image.Image) -> str:
    small = img.copy().convert("RGB")
    small.thumbnail((48, 48))
    quantized = small.quantize(colors=8, method=Image.Quantize.MEDIANCUT)
    palette = quantized.getpalette()
    counts = sorted(quantized.getcolors() or [], reverse=True)
    best = (196, 72, 54)
    best_score = -1.0
    for count, idx in counts:
        r, g, b = palette[idx * 3 : idx * 3 + 3]
        mx = max(r, g, b) / 255.0
        mn = min(r, g, b) / 255.0
        sat = 0.0 if mx == 0 else (mx - mn) / mx
        lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0
        if 0.14 < lum < 0.85:
            score = sat * 2.2 + (count / (48 * 48)) * 0.8 - abs(lum - 0.45) * 0.6
            if score > best_score:
                best_score = score
                best = (r, g, b)
    return "#{:02x}{:02x}{:02x}".format(*best)


def generate_cover_from_bytes(image_bytes: bytes, cover_out_path: str, max_width: int = 600) -> dict:
    with Image.open(io.BytesIO(image_bytes)) as im:
        im = ImageOps.exif_transpose(im)
        if im.mode not in ("RGB", "RGBA"):
            im = im.convert("RGB")
        elif im.mode == "RGBA":
            bg = Image.new("RGB", im.size, (18, 16, 15))
            bg.paste(im, mask=im.split()[3])
            im = bg
        orig_w, orig_h = im.size
        if orig_w > max_width:
            new_h = max(1, int(orig_h * (max_width / orig_w)))
            im = im.resize((max_width, new_h), Image.Resampling.LANCZOS)
        dominant = extract_dominant_color(im)
        os.makedirs(os.path.dirname(os.path.abspath(cover_out_path)), exist_ok=True)
        out_ext = Path(cover_out_path).suffix.lower()
        if out_ext == ".webp":
            im.save(cover_out_path, format="WEBP", quality=86, method=4)
        else:
            im.save(cover_out_path, format="JPEG", quality=88, optimize=True)
        return {
            "coverWidth": im.size[0],
            "coverHeight": im.size[1],
            "dominantColor": dominant,
        }


# ---------- ZIP / EPUB ----------

def list_zip_entries(file_path: str):
    pages = []
    meta_files = {}
    zip_comment_meta = {}
    with zipfile.ZipFile(file_path, "r") as zf:
        if zf.comment:
            zip_comment_meta = parse_comicbookinfo_comment(zf.comment)
        for info in zf.infolist():
            if info.is_dir() or info.file_size == 0:
                continue
            name = info.filename
            base = os.path.basename(name.replace("\\", "/")).lower()
            if base == "comicinfo.xml" and "comicinfo" not in meta_files:
                meta_files["comicinfo"] = name
            elif base == "comet.xml" and "comet" not in meta_files:
                meta_files["comet"] = name
            elif is_valid_image_entry(name):
                pages.append(name)
    pages.sort(key=natural_key)
    return pages, meta_files, zip_comment_meta


def list_epub_entries(file_path: str):
    meta = {}
    ordered_images = []
    subjects = []
    with zipfile.ZipFile(file_path, "r") as zf:
        names = set(zf.namelist())
        opf_path = None
        if "META-INF/container.xml" in names:
            try:
                croot = ET.fromstring(zf.read("META-INF/container.xml"))
                for elem in croot.iter():
                    if elem.tag.endswith("rootfile") and elem.attrib.get("full-path"):
                        opf_path = elem.attrib["full-path"]
                        break
            except Exception:
                pass
        if opf_path and opf_path in names:
            try:
                opf_dir = os.path.dirname(opf_path)
                oroot = ET.fromstring(zf.read(opf_path))
                for elem in oroot.iter():
                    tag = elem.tag.split("}")[-1].lower()
                    if tag == "title" and elem.text and "title" not in meta:
                        meta["title"] = elem.text.strip()
                    elif tag == "creator" and elem.text and "writer" not in meta:
                        meta["writer"] = elem.text.strip()
                    elif tag == "publisher" and elem.text and "publisher" not in meta:
                        meta["publisher"] = elem.text.strip()
                    elif tag == "description" and elem.text and "summary" not in meta:
                        meta["summary"] = elem.text.strip()[:4000]
                    elif tag == "language" and elem.text and "language" not in meta:
                        meta["language"] = elem.text.strip()[:12]
                    elif tag == "date" and elem.text and "year" not in meta:
                        m = re.search(r"(19\d\d|20\d\d)", elem.text)
                        if m:
                            meta["year"] = int(m.group(1))
                    elif tag == "subject" and elem.text and elem.text.strip():
                        subjects.append(elem.text.strip())
                    elif tag == "spine" and elem.attrib.get("page-progression-direction") == "rtl":
                        meta["readingDirection"] = "rtl"
                if subjects:
                    meta["tags"] = list(dict.fromkeys(subjects))[:16]
                    meta["comicType"] = subjects[0][:80]

                manifest = {}
                cover_href = None
                for elem in oroot.iter():
                    tag = elem.tag.split("}")[-1].lower()
                    if tag == "item" and elem.attrib.get("id") and elem.attrib.get("href"):
                        href = elem.attrib["href"]
                        full = os.path.normpath(os.path.join(opf_dir, href)).replace("\\", "/") if opf_dir else href
                        manifest[elem.attrib["id"]] = (full, elem.attrib.get("media-type", ""), elem.attrib.get("properties", ""))
                        if "cover-image" in elem.attrib.get("properties", "") and full in names:
                            cover_href = full
                if cover_href and is_valid_image_entry(cover_href):
                    ordered_images.append(cover_href)
                for elem in oroot.iter():
                    tag = elem.tag.split("}")[-1].lower()
                    if tag == "itemref":
                        idref = elem.attrib.get("idref")
                        if idref in manifest:
                            full, mtype, _ = manifest[idref]
                            if full in names and ("html" in mtype or full.endswith((".xhtml", ".html", ".htm"))):
                                try:
                                    doc = zf.read(full).decode("utf-8", errors="ignore")
                                    doc_dir = os.path.dirname(full)
                                    for match in re.findall(r'(?:src|href|xlink:href)=["\']([^"\']+)["\']', doc):
                                        img_path = os.path.normpath(os.path.join(doc_dir, match.split("#")[0])).replace("\\", "/")
                                        if img_path in names and is_valid_image_entry(img_path) and img_path not in ordered_images:
                                            ordered_images.append(img_path)
                                except Exception:
                                    pass
            except Exception:
                pass
    all_pages, meta_files, zip_comment_meta = list_zip_entries(file_path)
    merged_meta = {**zip_comment_meta, **meta}
    if len(ordered_images) >= max(1, len(all_pages) // 2):
        for p in all_pages:
            if p not in ordered_images:
                ordered_images.append(p)
        return ordered_images, meta_files, merged_meta
    return all_pages, meta_files, merged_meta


def read_zip_member(file_path: str, member_name: str) -> bytes:
    with zipfile.ZipFile(file_path, "r") as zf:
        return zf.read(member_name)


# ---------- TAR ----------

def list_tar_entries(file_path: str):
    pages = []
    meta_files = {}
    with tarfile.open(file_path, "r:*") as tf:
        for member in tf.getmembers():
            if not member.isfile() or member.size == 0:
                continue
            name = member.name
            base = os.path.basename(name.replace("\\", "/")).lower()
            if base == "comicinfo.xml" and "comicinfo" not in meta_files:
                meta_files["comicinfo"] = name
            elif base == "comet.xml" and "comet" not in meta_files:
                meta_files["comet"] = name
            elif is_valid_image_entry(name):
                pages.append(name)
    pages.sort(key=natural_key)
    return pages, meta_files


def read_tar_member(file_path: str, member_name: str) -> bytes:
    with tarfile.open(file_path, "r:*") as tf:
        f = tf.extractfile(member_name)
        if f is None:
            raise FileNotFoundError(member_name)
        return f.read()


# ---------- LIBARCHIVE (RAR, RAR5, 7Z) ----------

def list_libarchive_entries(file_path: str):
    if libarchive is None:
        raise RuntimeError("python3-libarchive-c is not available")
    pages = []
    meta_files = {}
    with libarchive.file_reader(file_path) as archive:
        for entry in archive:
            if not entry.isfile:
                continue
            name = entry.pathname
            if not name:
                continue
            base = os.path.basename(name.replace("\\", "/")).lower()
            if base == "comicinfo.xml" and "comicinfo" not in meta_files:
                meta_files["comicinfo"] = name
            elif base == "comet.xml" and "comet" not in meta_files:
                meta_files["comet"] = name
            elif is_valid_image_entry(name):
                pages.append(name)
    pages.sort(key=natural_key)
    return pages, meta_files


def read_libarchive_members(file_path: str, targets: set) -> dict:
    if libarchive is None:
        raise RuntimeError("python3-libarchive-c is not available")
    found = {}
    with libarchive.file_reader(file_path) as archive:
        for entry in archive:
            if not entry.isfile:
                continue
            name = entry.pathname
            if name in targets:
                chunks = [block for block in entry.get_blocks()]
                found[name] = b"".join(chunks)
                if len(found) == len(targets):
                    break
    return found


# ---------- 7Z CLI FALLBACK ----------

def list_7z_cli_entries(file_path: str):
    proc = subprocess.run(
        ["7z", "l", "-slt", "-ba", file_path],
        capture_output=True,
        text=True,
        check=True,
        timeout=60,
    )
    pages = []
    meta_files = {}
    current = {}
    for line in proc.stdout.splitlines() + [""]:
        if not line.strip():
            path = current.get("Path")
            is_dir = current.get("Folder") == "+" or (current.get("Attributes", "").startswith("D"))
            size = int(current.get("Size", "0") or "0")
            if path and not is_dir and size > 0:
                base = os.path.basename(path.replace("\\", "/")).lower()
                if base == "comicinfo.xml" and "comicinfo" not in meta_files:
                    meta_files["comicinfo"] = path
                elif base == "comet.xml" and "comet" not in meta_files:
                    meta_files["comet"] = path
                elif is_valid_image_entry(path):
                    pages.append(path)
            current = {}
        elif " = " in line:
            k, v = line.split(" = ", 1)
            current[k.strip()] = v.strip()
    pages.sort(key=natural_key)
    return pages, meta_files


def read_7z_cli_member(file_path: str, member_name: str) -> bytes:
    proc = subprocess.run(
        ["7z", "e", "-so", file_path, member_name],
        capture_output=True,
        check=True,
        timeout=60,
    )
    return proc.stdout


def read_7z_cli_members_batch(file_path: str, member_names: list) -> dict:
    """Extract multiple archive members in a single 7z invocation."""
    if not member_names:
        return {}
    if len(member_names) == 1:
        return {member_names[0]: read_7z_cli_member(file_path, member_names[0])}
    found = {}
    with tempfile.TemporaryDirectory(prefix="comic_7z_") as td:
        subprocess.run(
            ["7z", "x", "-y", f"-o{td}", file_path, *member_names],
            capture_output=True,
            check=True,
            timeout=180,
        )
        for name in member_names:
            norm = name.replace("\\", "/").lstrip("/")
            candidate = os.path.join(td, norm)
            if os.path.isfile(candidate):
                with open(candidate, "rb") as f:
                    found[name] = f.read()
    return found


def read_tar_members_batch(file_path: str, targets: set) -> dict:
    """Extract multiple members in a single sequential pass through a TAR archive."""
    found = {}
    with tarfile.open(file_path, "r:*") as tf:
        for member in tf:
            if not member.isfile():
                continue
            if member.name in targets:
                f = tf.extractfile(member)
                if f is not None:
                    found[member.name] = f.read()
                if len(found) == len(targets):
                    break
    return found


# ---------- WORKER IN-MEMORY CACHES (MANIFEST + OPEN ZIP HANDLES) ----------

_MANIFEST_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_MANIFEST_CACHE_MAX = 64

_ZIP_CACHE: "OrderedDict[tuple, zipfile.ZipFile]" = OrderedDict()
_ZIP_CACHE_MAX = 8


def _file_sig(file_path: str) -> tuple:
    st = os.stat(file_path)
    return (file_path, st.st_mtime_ns, st.st_size)


def get_cached_zip(file_path: str) -> zipfile.ZipFile:
    sig = _file_sig(file_path)
    zf = _ZIP_CACHE.get(sig)
    if zf is not None:
        _ZIP_CACHE.move_to_end(sig)
        return zf
    # Close any stale handle for same file path
    for k in list(_ZIP_CACHE.keys()):
        if k[0] == file_path:
            try:
                _ZIP_CACHE.pop(k).close()
            except Exception:
                pass
    zf = zipfile.ZipFile(file_path, "r")
    _ZIP_CACHE[sig] = zf
    while len(_ZIP_CACHE) > _ZIP_CACHE_MAX:
        _, old = _ZIP_CACHE.popitem(last=False)
        try:
            old.close()
        except Exception:
            pass
    return zf


def load_or_build_manifest(file_path: str, manifest_path: str = None, original_ext: str = "") -> dict:
    sig = _file_sig(file_path)
    cached = _MANIFEST_CACHE.get(sig)
    if cached is not None:
        _MANIFEST_CACHE.move_to_end(sig)
        return cached

    if manifest_path and os.path.isfile(manifest_path):
        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if (
                isinstance(data, dict)
                and data.get("mtime_ns") == sig[1]
                and data.get("size") == sig[2]
                and isinstance(data.get("pages"), list)
                and data.get("container")
            ):
                _MANIFEST_CACHE[sig] = data
                while len(_MANIFEST_CACHE) > _MANIFEST_CACHE_MAX:
                    _MANIFEST_CACHE.popitem(last=False)
                return data
        except Exception:
            pass

    container = detect_magic(file_path, original_ext)
    if container == "pdf":
        page_count, _ = inspect_pdf(file_path)
        manifest = {
            "container": "pdf",
            "backend": "pdf",
            "pages": [],
            "pageCount": page_count,
            "mtime_ns": sig[1],
            "size": sig[2],
        }
    else:
        pages, _, _, backend = list_archive_entries_with_backend(container, file_path)
        manifest = {
            "container": container,
            "backend": backend,
            "pages": pages,
            "pageCount": len(pages),
            "mtime_ns": sig[1],
            "size": sig[2],
        }

    _MANIFEST_CACHE[sig] = manifest
    while len(_MANIFEST_CACHE) > _MANIFEST_CACHE_MAX:
        _MANIFEST_CACHE.popitem(last=False)

    if manifest_path:
        try:
            os.makedirs(os.path.dirname(os.path.abspath(manifest_path)), exist_ok=True)
            tmp = f"{manifest_path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(manifest, f)
            os.replace(tmp, manifest_path)
        except Exception:
            pass

    return manifest


def write_manifest_file(manifest_path: str, file_path: str, container: str, backend: str, pages: list, page_count: int = None):
    if not manifest_path:
        return
    try:
        sig = _file_sig(file_path)
        manifest = {
            "container": container,
            "backend": backend,
            "pages": pages,
            "pageCount": page_count if page_count is not None else len(pages),
            "mtime_ns": sig[1],
            "size": sig[2],
        }
        _MANIFEST_CACHE[sig] = manifest
        while len(_MANIFEST_CACHE) > _MANIFEST_CACHE_MAX:
            _MANIFEST_CACHE.popitem(last=False)
        os.makedirs(os.path.dirname(os.path.abspath(manifest_path)), exist_ok=True)
        tmp = f"{manifest_path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(manifest, f)
        os.replace(tmp, manifest_path)
    except Exception:
        pass


# ---------- PDF ----------

def inspect_pdf(file_path: str):
    proc = subprocess.run(
        ["pdfinfo", file_path],
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    page_count = 0
    meta = {}
    for line in proc.stdout.splitlines():
        if ":" not in line:
            continue
        key, val = line.split(":", 1)
        key = key.strip().lower()
        val = val.strip()
        if not val:
            continue
        if key == "pages":
            page_count = int(val)
        elif key == "title":
            meta["title"] = val
        elif key == "author":
            meta["writer"] = val
        elif key == "subject":
            meta["summary"] = val[:4000]
        elif key == "keywords":
            tags = [t.strip() for t in re.split(r"[,;/]", val) if t.strip()]
            if tags:
                meta["tags"] = list(dict.fromkeys(tags))[:16]
        elif key == "creationdate":
            m = re.search(r"(19\d\d|20\d\d)", val)
            if m:
                meta["year"] = int(m.group(1))
    return page_count, meta


def render_pdf_page_bytes(file_path: str, page_index: int, dpi: int = 150) -> bytes:
    page_num = page_index + 1
    with tempfile.TemporaryDirectory(prefix="comic_pdf_") as td:
        prefix = os.path.join(td, "page")
        subprocess.run(
            ["pdftoppm", "-jpeg", "-jpegopt", "quality=88", "-r", str(dpi), "-f", str(page_num), "-l", str(page_num), file_path, prefix],
            capture_output=True,
            check=True,
            timeout=60,
        )
        files = sorted(Path(td).glob("page*.jpg"))
        if not files:
            raise RuntimeError(f"Failed to render PDF page {page_num}")
        return files[0].read_bytes()


# ---------- UNIFIED OPERATIONS ----------

def list_archive_entries_with_backend(container: str, file_path: str):
    if container == "epub":
        pages, meta_files, epub_meta = list_epub_entries(file_path)
        return pages, meta_files, epub_meta, "zip"
    if container == "zip":
        try:
            pages, meta_files, comment_meta = list_zip_entries(file_path)
            return pages, meta_files, comment_meta, "zip"
        except zipfile.BadZipFile:
            pass
    if container == "tar":
        try:
            pages, meta_files = list_tar_entries(file_path)
            return pages, meta_files, {}, "tar"
        except tarfile.TarError:
            pass
    try:
        pages, meta_files = list_libarchive_entries(file_path)
        if pages:
            return pages, meta_files, {}, "libarchive"
    except Exception as la_err:
        if container == "rar":
            try:
                pages, meta_files = list_7z_cli_entries(file_path)
                if pages:
                    return pages, meta_files, {}, "7z"
            except Exception:
                raise la_err
    pages, meta_files = list_7z_cli_entries(file_path)
    return pages, meta_files, {}, "7z"


def read_members_with_backend(backend: str, file_path: str, targets: list) -> dict:
    if not targets:
        return {}
    if backend == "zip":
        zf = get_cached_zip(file_path)
        return {t: zf.read(t) for t in targets}
    if backend == "tar":
        return read_tar_members_batch(file_path, set(targets))
    if backend == "libarchive":
        try:
            return read_libarchive_members(file_path, set(targets))
        except Exception:
            return read_7z_cli_members_batch(file_path, list(targets))
    return read_7z_cli_members_batch(file_path, list(targets))


def list_and_read_archive(container: str, file_path: str):
    pages, meta_files, extra_meta, backend = list_archive_entries_with_backend(container, file_path)
    return pages, meta_files, extra_meta, lambda targets: read_members_with_backend(backend, file_path, list(targets))


def process_and_save_page(raw: bytes, out_path: str, max_width: int = 1800, quality: int = 82) -> dict:
    """Ultra-fast comic page normalization: zero-cost passthrough for compact web images, fast JPEG for heavy scans."""
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    tmp_path = f"{out_path}.{os.getpid()}.tmp"
    try:
        with Image.open(io.BytesIO(raw)) as im:
            orig_format = (im.format or "").upper()
            exif = im.getexif()
            orientation = exif.get(274, 1) if exif else 1
            needs_transpose = orientation != 1
            if needs_transpose:
                im = ImageOps.exif_transpose(im)

            w, h = im.size
            exceeds_width = bool(max_width and w > max_width)
            # Zero-CPU passthrough when image is already compact web format within target width
            is_compact_web = (
                not needs_transpose
                and not exceeds_width
                and orig_format in {"JPEG", "WEBP", "GIF"}
                and im.mode in {"RGB", "RGBA", "L", "P"}
                and len(raw) <= 600_000
            )
            if is_compact_web:
                with open(tmp_path, "wb") as f:
                    f.write(raw)
                os.replace(tmp_path, out_path)
                mime_map = {"JPEG": "image/jpeg", "WEBP": "image/webp", "GIF": "image/gif"}
                return {"mime": mime_map[orig_format], "width": w, "height": h}

            if im.mode == "RGBA":
                bg = Image.new("RGB", im.size, (18, 16, 15))
                bg.paste(im, mask=im.split()[3])
                im = bg
            elif im.mode != "RGB":
                im = im.convert("RGB")

            if exceeds_width:
                new_h = max(1, int(h * (max_width / w)))
                im = im.resize((max_width, new_h), Image.Resampling.BILINEAR)
                w, h = im.size

            # JPEG via libjpeg-turbo is ~10x faster to encode on CPU (~35ms vs ~380ms WebP)
            # and hardware-decodes instantaneously on tablets/desktops
            im.save(tmp_path, format="JPEG", quality=quality, optimize=False)
            os.replace(tmp_path, out_path)
            return {"mime": "image/jpeg", "width": w, "height": h}
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        raise


def write_page_meta(meta_path: str, info: dict):
    tmp = f"{meta_path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(info, f)
    os.replace(tmp, meta_path)


def render_pdf_pages_batch(file_path: str, page_indices: list, dpi: int = 155) -> dict:
    """Render one or multiple PDF pages. Uses single pdftoppm call if contiguous."""
    if not page_indices:
        return {}
    ordered = sorted(set(page_indices))
    if len(ordered) == 1:
        return {ordered[0]: render_pdf_page_bytes(file_path, ordered[0], dpi=dpi)}
    results = {}
    is_contiguous = (ordered[-1] - ordered[0] + 1) == len(ordered)
    if is_contiguous:
        first_p = ordered[0] + 1
        last_p = ordered[-1] + 1
        with tempfile.TemporaryDirectory(prefix="comic_pdf_") as td:
            prefix = os.path.join(td, "page")
            subprocess.run(
                ["pdftoppm", "-jpeg", "-jpegopt", "quality=85", "-r", str(dpi), "-f", str(first_p), "-l", str(last_p), file_path, prefix],
                capture_output=True,
                check=True,
                timeout=120,
            )
            files = sorted(Path(td).glob("page*.jpg"), key=lambda p: natural_key(p.name))
            for idx, fpath in zip(ordered, files):
                results[idx] = fpath.read_bytes()
        return results
    for idx in ordered:
        results[idx] = render_pdf_page_bytes(file_path, idx, dpi=dpi)
    return results


def do_inspect(file_path: str, cover_out: str, cover_page: int = 0, original_ext: str = "", manifest_out: str = None) -> dict:
    cover_page = max(0, int(cover_page))
    orig_ext = original_ext or Path(file_path).suffix

    container = detect_magic(file_path, orig_ext)
    if container == "unknown":
        raise RuntimeError("El archivo no corresponde a un formato de cómic válido (CBR, CBZ, CB7, CBT, PDF o EPUB).")

    detected_fmt = format_label(container, orig_ext)

    if container == "pdf":
        page_count, meta = inspect_pdf(file_path)
        if page_count <= 0:
            raise RuntimeError("El archivo PDF no contiene páginas legibles.")
        inferred = infer_comic_type(meta)
        if inferred:
            meta["comicType"] = inferred
        idx = min(cover_page, page_count - 1)
        cover_bytes = render_pdf_page_bytes(file_path, idx, dpi=140)
        cover_info = generate_cover_from_bytes(cover_bytes, cover_out)
        write_manifest_file(manifest_out, file_path, "pdf", "pdf", [], page_count=page_count)
        return {
            "ok": True,
            "detectedFormat": detected_fmt,
            "container": container,
            "pageCount": page_count,
            "coverPage": idx,
            **cover_info,
            "metadata": meta,
        }

    pages, meta_files, extra_meta, backend = list_archive_entries_with_backend(container, file_path)
    if not pages:
        raise RuntimeError("El archivo no contiene páginas de imagen válidas de un cómic.")

    write_manifest_file(manifest_out, file_path, container, backend, pages)

    idx = min(cover_page, len(pages) - 1)
    targets = [pages[idx]]
    for mf in meta_files.values():
        targets.append(mf)
    blobs = read_members_with_backend(backend, file_path, targets)

    cover_bytes = blobs.get(pages[idx])
    if not cover_bytes:
        raise RuntimeError("No se pudo extraer la portada del archivo.")

    meta = dict(extra_meta)
    if "comet" in meta_files and meta_files["comet"] in blobs:
        meta.update(parse_comet_xml(blobs[meta_files["comet"]]))
    if "comicinfo" in meta_files and meta_files["comicinfo"] in blobs:
        meta.update(parse_comic_info_xml(blobs[meta_files["comicinfo"]]))

    inferred = infer_comic_type(meta)
    if inferred:
        meta["comicType"] = inferred

    cover_info = generate_cover_from_bytes(cover_bytes, cover_out)
    return {
        "ok": True,
        "detectedFormat": detected_fmt,
        "container": container,
        "pageCount": len(pages),
        "coverPage": idx,
        **cover_info,
        "metadata": meta,
    }


def do_page(file_path: str, page_index: int, out_path: str, max_width: int = 1800, quality: int = 82, manifest_path: str = None) -> dict:
    page_index = max(0, int(page_index))
    manifest = load_or_build_manifest(file_path, manifest_path=manifest_path)
    container = manifest["container"]
    backend = manifest.get("backend", container)

    if container == "pdf":
        page_count = manifest.get("pageCount", 0)
        if page_index >= page_count:
            raise IndexError("Página fuera de rango.")
        raw = render_pdf_page_bytes(file_path, page_index, dpi=155)
        info = process_and_save_page(raw, out_path, max_width=max_width, quality=quality)
        return {"ok": True, **info}

    pages = manifest["pages"]
    if page_index >= len(pages):
        raise IndexError("Página fuera de rango.")
    target = pages[page_index]
    blobs = read_members_with_backend(backend, file_path, [target])
    raw = blobs.get(target)
    if not raw:
        raise RuntimeError("No se pudo extraer la página solicitada.")

    info = process_and_save_page(raw, out_path, max_width=max_width, quality=quality)
    return {"ok": True, **info}


def do_batch_pages(
    file_path: str,
    page_indices: list,
    out_dir: str,
    max_width: int = 1800,
    width_tag: str = "1800",
    quality: int = 82,
    manifest_path: str = None,
    on_page_ready=None,
) -> dict:
    """
    Extract & cache multiple pages in a SINGLE archive pass.
    Emits on_page_ready(idx, info) immediately as each page hits disk so TTFB is minimal.
    """
    os.makedirs(out_dir, exist_ok=True)
    manifest = load_or_build_manifest(file_path, manifest_path=manifest_path)
    container = manifest["container"]
    backend = manifest.get("backend", container)
    page_count = manifest.get("pageCount", len(manifest.get("pages") or []))

    valid_indices = []
    for idx in page_indices:
        i = int(idx)
        if 0 <= i < page_count and i not in valid_indices:
            valid_indices.append(i)

    results = {}
    pending = []
    for i in valid_indices:
        img_path = os.path.join(out_dir, f"p_{i}_{width_tag}.bin")
        meta_path = os.path.join(out_dir, f"p_{i}_{width_tag}.json")
        if os.path.isfile(img_path) and os.path.isfile(meta_path):
            try:
                with open(meta_path, "r", encoding="utf-8") as f:
                    info = json.load(f)
                results[str(i)] = info
                if on_page_ready:
                    on_page_ready(i, info)
                continue
            except Exception:
                pass
        pending.append(i)

    if not pending:
        return {"ok": True, "container": container, "pages": results}

    def save_one(i: int, raw: bytes):
        img_path = os.path.join(out_dir, f"p_{i}_{width_tag}.bin")
        meta_path = os.path.join(out_dir, f"p_{i}_{width_tag}.json")
        info = process_and_save_page(raw, img_path, max_width=max_width, quality=quality)
        write_page_meta(meta_path, info)
        results[str(i)] = info
        if on_page_ready:
            on_page_ready(i, info)

    if container == "pdf":
        blobs = render_pdf_pages_batch(file_path, pending, dpi=155)
        for i in pending:
            raw = blobs.get(i)
            if raw:
                save_one(i, raw)
        return {"ok": True, "container": container, "pages": results}

    pages = manifest["pages"]
    name_to_idx = {pages[i]: i for i in pending}

    if backend == "zip":
        zf = get_cached_zip(file_path)
        for i in pending:
            save_one(i, zf.read(pages[i]))
        return {"ok": True, "container": container, "pages": results}

    if backend == "libarchive" and libarchive is not None:
        remaining = set(name_to_idx.keys())
        try:
            with libarchive.file_reader(file_path) as archive:
                for entry in archive:
                    if not entry.isfile:
                        continue
                    name = entry.pathname
                    if name in remaining:
                        raw = b"".join(entry.get_blocks())
                        save_one(name_to_idx[name], raw)
                        remaining.remove(name)
                        if not remaining:
                            break
            if not remaining:
                return {"ok": True, "container": container, "pages": results}
            blobs = read_7z_cli_members_batch(file_path, list(remaining))
            for name, raw in blobs.items():
                save_one(name_to_idx[name], raw)
            return {"ok": True, "container": container, "pages": results}
        except Exception:
            blobs = read_7z_cli_members_batch(file_path, list(name_to_idx.keys()))
            for name, raw in blobs.items():
                save_one(name_to_idx[name], raw)
            return {"ok": True, "container": container, "pages": results}

    blobs = read_members_with_backend(backend, file_path, list(name_to_idx.keys()))
    for name, raw in blobs.items():
        save_one(name_to_idx[name], raw)

    return {"ok": True, "container": container, "pages": results}


def do_regenerate_cover(file_path: str, cover_out: str, cover_page: int = 0, manifest_path: str = None) -> dict:
    manifest = load_or_build_manifest(file_path, manifest_path=manifest_path)
    container = manifest["container"]
    backend = manifest.get("backend", container)
    page_count = manifest.get("pageCount", len(manifest.get("pages") or []))
    if page_count <= 0:
        raise RuntimeError("El archivo no tiene páginas válidas.")
    idx = max(0, min(int(cover_page), page_count - 1))

    if container == "pdf":
        cover_bytes = render_pdf_page_bytes(file_path, idx, dpi=140)
    else:
        target = manifest["pages"][idx]
        blobs = read_members_with_backend(backend, file_path, [target])
        cover_bytes = blobs.get(target)
        if not cover_bytes:
            raise RuntimeError("No se pudo extraer la página elegida como portada.")

    cover_info = generate_cover_from_bytes(cover_bytes, cover_out)
    return {"ok": True, "coverPage": idx, **cover_info}


def cmd_inspect(args):
    res = do_inspect(
        args.file,
        args.cover_out,
        cover_page=args.cover_page,
        original_ext=args.original_ext,
        manifest_out=args.manifest_out,
    )
    print(json.dumps(res))


def cmd_page(args):
    res = do_page(
        args.file,
        args.page_index,
        args.out,
        max_width=args.max_width,
        quality=args.quality,
        manifest_path=args.manifest,
    )
    print(json.dumps(res))


def cmd_worker(_args):
    """Persistent JSON-lines worker eliminating Python startup & keeping ZIP/manifest caches hot."""
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd")
            if cmd == "ping":
                out = {"ok": True, "pong": True}
            elif cmd == "inspect":
                out = do_inspect(
                    req["file"],
                    req["cover_out"],
                    cover_page=req.get("cover_page", 0),
                    original_ext=req.get("original_ext", ""),
                    manifest_out=req.get("manifest_out"),
                )
            elif cmd == "cover":
                out = do_regenerate_cover(
                    req["file"],
                    req["cover_out"],
                    cover_page=req.get("cover_page", 0),
                    manifest_path=req.get("manifest_path"),
                )
            elif cmd == "page":
                out = do_page(
                    req["file"],
                    req["page_index"],
                    req["out"],
                    max_width=req.get("max_width", 1800),
                    quality=req.get("quality", 82),
                    manifest_path=req.get("manifest_path"),
                )
            elif cmd == "batch_pages":
                def emit_page(p_idx, p_info):
                    sys.stdout.write(json.dumps({"id": req_id, "event": "page", "index": p_idx, "info": p_info}) + "\n")
                    sys.stdout.flush()

                out = do_batch_pages(
                    req["file"],
                    req.get("pages", []),
                    req["out_dir"],
                    max_width=req.get("max_width", 1800),
                    width_tag=str(req.get("width_tag", req.get("max_width", 1800))),
                    quality=req.get("quality", 82),
                    manifest_path=req.get("manifest_path"),
                    on_page_ready=emit_page,
                )
            else:
                raise ValueError(f"Unknown worker cmd: {cmd}")
            sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": out}) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc)}) + "\n")
            sys.stdout.flush()


def main():
    parser = argparse.ArgumentParser(description="Comic Archive Tool")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ins = sub.add_parser("inspect")
    p_ins.add_argument("file")
    p_ins.add_argument("cover_out")
    p_ins.add_argument("--cover-page", type=int, default=0)
    p_ins.add_argument("--original-ext", default="")
    p_ins.add_argument("--manifest-out", default=None)

    p_page = sub.add_parser("page")
    p_page.add_argument("file")
    p_page.add_argument("page_index", type=int)
    p_page.add_argument("out")
    p_page.add_argument("--max-width", type=int, default=1800)
    p_page.add_argument("--quality", type=int, default=82)
    p_page.add_argument("--manifest", default=None)

    sub.add_parser("worker")

    args = parser.parse_args()
    try:
        if args.cmd == "inspect":
            cmd_inspect(args)
        elif args.cmd == "page":
            cmd_page(args)
        elif args.cmd == "worker":
            cmd_worker(args)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
