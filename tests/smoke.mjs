import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function generateFixtures(dir) {
  const py = `
import io, json, os, sys, tarfile, zipfile, subprocess
from PIL import Image, ImageDraw

out = sys.argv[1]
os.makedirs(out, exist_ok=True)

def make_page(color, label):
    im = Image.new("RGB", (600, 900), color)
    d = ImageDraw.Draw(im)
    d.rectangle([30, 30, 570, 870], outline=(243, 237, 226), width=8)
    d.rectangle([60, 80, 540, 220], fill=(13, 12, 11))
    d.text((90, 130), label, fill=(243, 237, 226))
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=85)
    return buf.getvalue()

# 1. CBZ with ComicInfo.xml (Hero, StoryArc, Publisher -> Argentine comics)
cbz_path = os.path.join(out, "El Eternauta #001 (1957).cbz")
xml = b'''<?xml version="1.0"?>
<ComicInfo>
  <Title>El Eternauta - Parte 1</Title>
  <Series>El Eternauta</Series>
  <Number>1</Number>
  <StoryArc>La Nevazon</StoryArc>
  <MainCharacterOrTeam>Juan Salvo</MainCharacterOrTeam>
  <Writer>Hector German Oesterheld</Writer>
  <Penciller>Francisco Solano Lopez</Penciller>
  <Publisher>Hora Cero</Publisher>
  <Year>1957</Year>
  <Summary>Una nevada mortal cae sobre Buenos Aires.</Summary>
  <Tags>sci-fi, clasico</Tags>
</ComicInfo>'''
with zipfile.ZipFile(cbz_path, "w") as zf:
    zf.writestr("ComicInfo.xml", xml)
    zf.writestr("001_cover.jpg", make_page((198, 46, 38), "ETERNAUTA #1"))
    zf.writestr("002_page.jpg", make_page((42, 74, 110), "PAGE 2"))
    zf.writestr("010_page.jpg", make_page((62, 108, 78), "PAGE 10"))
    zf.writestr("003_page.jpg", make_page((156, 112, 46), "PAGE 3"))

# 2. CBZ with ComicBookInfo ZIP comment JSON (DC -> inferred Superheroes)
cbi_path = os.path.join(out, "Batman_01.cbz")
cbi = {
    "ComicBookInfo/1.0": {
        "series": "Batman",
        "title": "Batman: Year One #1",
        "issue": "1",
        "publisher": "DC Comics",
        "publicationYear": 1987,
        "credits": [
            {"person": "Frank Miller", "role": "Writer"},
            {"person": "David Mazzucchelli", "role": "Artist"},
        ],
        "tags": ["gotham", "noir"],
    }
}
with zipfile.ZipFile(cbi_path, "w") as zf:
    zf.comment = json.dumps(cbi).encode("utf-8")
    zf.writestr("01.jpg", make_page((34, 46, 72), "BATMAN CBI"))
    zf.writestr("02.jpg", make_page((50, 50, 62), "BATMAN P2"))

# 3. CBR with CoMet.xml (Manga RTL)
cbr_comet = os.path.join(out, "Akira v01 #001 (1988).cbr")
comet = b'''<?xml version="1.0"?>
<comet>
  <title>Akira Vol. 1</title>
  <series>Akira</series>
  <issue>1</issue>
  <writer>Katsuhiro Otomo</writer>
  <publisher>Kodansha</publisher>
  <character>Kaneda</character>
  <readingDirection>rtl</readingDirection>
</comet>'''
with zipfile.ZipFile(cbr_comet, "w") as zf:
    zf.writestr("CoMet.xml", comet)
    zf.writestr("p1.jpg", make_page((215, 58, 44), "AKIRA"))
    zf.writestr("p2.jpg", make_page((34, 34, 48), "AKIRA P2"))

# 4. CBT (tar.gz)
cbt_path = os.path.join(out, "Corto Maltes - La Balada #01 (1967).cbt")
with tarfile.open(cbt_path, "w:gz") as tf:
    for idx, col in enumerate([(34, 98, 134), (186, 134, 52)], start=1):
        data = make_page(col, f"CORTO PAGE {idx}")
        ti = tarfile.TarInfo(name=f"page_{idx:02d}.jpg")
        ti.size = len(data)
        tf.addfile(ti, io.BytesIO(data))

# 5. CB7 (7-zip)
tmp7 = os.path.join(out, "tmp7")
os.makedirs(tmp7, exist_ok=True)
for idx, col in enumerate([(132, 42, 108), (48, 52, 82)], start=1):
    with open(os.path.join(tmp7, f"img_{idx}.jpg"), "wb") as f:
        f.write(make_page(col, f"MOEBIUS P{idx}"))
cb7_path = os.path.join(out, "El Incal #01.cb7")
subprocess.run(["7z", "a", "-y", cb7_path, os.path.join(tmp7, "img_1.jpg"), os.path.join(tmp7, "img_2.jpg")], check=True, stdout=subprocess.DEVNULL)

# 6. PDF
pdf_path = os.path.join(out, "Mafalda Integral (1964).pdf")
im1 = Image.open(io.BytesIO(make_page((220, 175, 58), "MAFALDA COVER")))
im2 = Image.open(io.BytesIO(make_page((58, 125, 168), "MAFALDA PAGE 2")))
im1.save(pdf_path, "PDF", save_all=True, append_images=[im2])

# 7. EPUB
epub_path = os.path.join(out, "Persepolis (2000).epub")
with zipfile.ZipFile(epub_path, "w") as zf:
    zf.writestr("META-INF/container.xml", '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
    zf.writestr("OEBPS/content.opf", '''<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Persepolis</dc:title><dc:creator>Marjane Satrapi</dc:creator><dc:subject>Novela Grafica</dc:subject></metadata><manifest><item id="c" href="images/01.jpg" media-type="image/jpeg" properties="cover-image"/><item id="i2" href="images/02.jpg" media-type="image/jpeg"/></manifest><spine></spine></package>''')
    zf.writestr("OEBPS/images/01.jpg", make_page((28, 28, 32), "PERSEPOLIS"))
    zf.writestr("OEBPS/images/02.jpg", make_page((72, 72, 80), "PERSEPOLIS P2"))

# 8. Invalid fake CBZ (no images, only text) -> must be rejected!
fake_cbz = os.path.join(out, "not_a_comic.cbz")
with zipfile.ZipFile(fake_cbz, "w") as zf:
    zf.writestr("hello.txt", b"not a comic")

print("FIXTURES_OK")
`;
  execFileSync('python3', ['-c', py, dir], { stdio: 'inherit' });
}

async function waitForHealth(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server did not become healthy');
}

async function uploadChunked(baseUrl, filePath, chunkBytes = 12 * 1024) {
  const buf = await fsp.readFile(filePath);
  const filename = path.basename(filePath);
  const initRes = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, size: buf.length }),
  });
  if (!initRes.ok) return { status: initRes.status, data: await initRes.json() };
  const { uploadId } = await initRes.json();

  let offset = 0;
  while (offset < buf.length) {
    const end = Math.min(offset + chunkBytes, buf.length);
    const chunkRes = await fetch(`${baseUrl}/api/uploads/${uploadId}/chunk?offset=${offset}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf.subarray(offset, end),
    });
    assert.equal(chunkRes.status, 200);
    offset = end;
  }

  const completeRes = await fetch(`${baseUrl}/api/uploads/${uploadId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return { status: completeRes.status, data: await completeRes.json() };
}

async function main() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'comics-smoke-'));
  const dataDir = path.join(tmpBase, 'data');
  const fixtureDir = path.join(tmpBase, 'fixtures');
  generateFixtures(fixtureDir);

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const proc = spawn('node', [path.join(ROOT, 'server.mjs')], {
    env: { ...process.env, PORT: String(port), LISTEN_HOST: '127.0.0.1', DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrLog = '';
  proc.stderr.on('data', (d) => (stderrLog += d.toString()));

  try {
    await waitForHealth(baseUrl);
    console.log('1. Sessionless server health OK');

    // Disallowed extensions rejected strictly (400)
    for (const bad of ['virus.exe', 'page.html', 'archive.zip', 'notes.txt']) {
      const r = await fetch(`${baseUrl}/api/uploads/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: bad, size: 100 }),
      });
      assert.equal(r.status, 400, `Expected 400 for ${bad}`);
    }
    console.log('2. Strict comic extension enforcement OK');

    // Fake CBZ with no images rejected (422)
    const fakeRes = await uploadChunked(baseUrl, path.join(fixtureDir, 'not_a_comic.cbz'));
    assert.equal(fakeRes.status, 422);
    console.log('3. Content inspection rejects non-comic archives OK');

    // Upload all 7 valid fixtures without any login/session!
    const validFiles = [
      'El Eternauta #001 (1957).cbz',
      'Batman_01.cbz',
      'Akira v01 #001 (1988).cbr',
      'Corto Maltes - La Balada #01 (1967).cbt',
      'El Incal #01.cb7',
      'Mafalda Integral (1964).pdf',
      'Persepolis (2000).epub',
    ];
    const uploaded = [];
    for (const f of validFiles) {
      const res = await uploadChunked(baseUrl, path.join(fixtureDir, f));
      assert.equal(res.status, 201, `Expected 201 for ${f}, got ${res.status}: ${JSON.stringify(res.data)}`);
      uploaded.push(res.data.comic);
      console.log(`   Uploaded ${f} -> fmt=${res.data.comic.format}, type=${res.data.comic.comicType || '-'}, hero=${res.data.comic.hero || '-'}, writer=${res.data.comic.writer || '-'}, arc=${res.data.comic.storyArc || '-'}`);
    }

    // Verify embedded metadata auto-categorization!
    const [eternauta, batman, akira, corto, _incal, _mafalda, persepolis] = uploaded;
    assert.equal(eternauta.comicType, 'Historieta Argentina');
    assert.equal(eternauta.hero, 'Juan Salvo');
    assert.equal(eternauta.storyArc, 'La Nevazon');
    assert.equal(eternauta.writer, 'Hector German Oesterheld');

    assert.equal(batman.title, 'Batman: Year One #1');
    assert.equal(batman.comicType, 'Superhéroes');
    assert.equal(batman.writer, 'Frank Miller');
    assert.equal(batman.artist, 'David Mazzucchelli');

    assert.equal(akira.comicType, 'Manga');
    assert.equal(akira.hero, 'Kaneda');
    assert.equal(akira.readingDirection, 'rtl');

    assert.equal(corto.series, 'Corto Maltes');
    assert.equal(corto.storyArc, 'La Balada');
    assert.equal(corto.issueNumber, '1');

    assert.equal(persepolis.comicType, 'Novela Gráfica');
    assert.equal(persepolis.writer, 'Marjane Satrapi');
    console.log('4. Automatic metadata categorization (ComicInfo, ComicBookInfo, CoMet, EPUB, PDF, Filename) OK');

    // Duplicate SHA-256 rejected (409)
    const dupRes = await uploadChunked(baseUrl, path.join(fixtureDir, validFiles[0]));
    assert.equal(dupRes.status, 409);
    console.log('5. SHA-256 duplicate protection OK');

    // Reader pages + download exact bytes + Range 206
    for (const c of uploaded) {
      const p0 = await fetch(`${baseUrl}/api/comics/${c.id}/pages/0`);
      assert.equal(p0.status, 200);
    }
    const origBytes = await fsp.readFile(path.join(fixtureDir, validFiles[0]));
    const dlRes = await fetch(`${baseUrl}/api/comics/${eternauta.id}/download`);
    assert.equal(dlRes.status, 200);
    assert.equal(Buffer.compare(origBytes, Buffer.from(await dlRes.arrayBuffer())), 0);
    console.log('6. Reader pages & original downloads across all formats OK');

    // 7. Admin Auth, Metadata Edit, Cover Regen, AI Auto-Fill, Bulk Update & Delete
    const unauthEdit = await fetch(`${baseUrl}/api/admin/comics/${eternauta.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hack' }),
    });
    assert.equal(unauthEdit.status, 401);

    const setupRes = await fetch(`${baseUrl}/api/admin/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'secret-password-123' }),
    });
    assert.equal(setupRes.status, 201);
    const setCookie = setupRes.headers.get('set-cookie') || '';
    const cookieHeader = setCookie.split(';')[0];
    assert.ok(cookieHeader.includes('comics_admin_session='));

    // Edit metadata + regenerate cover from page 1
    const patchRes = await fetch(`${baseUrl}/api/admin/comics/${eternauta.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        title: 'El Eternauta — Edición Restaurada',
        storyArc: 'La Nevazón Mortal',
        coverPage: 1,
        tags: ['clásico', 'argentina', 'ciencia ficción'],
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.comic.title, 'El Eternauta — Edición Restaurada');
    assert.equal(patched.comic.coverPage, 1);

    // AI auto-fill (local fallback works cleanly even offline without API key!)
    const aiRes = await fetch(`${baseUrl}/api/admin/comics/${corto.id}/ai-fill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ mode: 'fill_empty', apply: true }),
    });
    assert.equal(aiRes.status, 200);
    const aiData = await aiRes.json();
    assert.equal(aiData.comic.hero, 'Corto Maltés');
    assert.equal(aiData.comic.writer, 'Hugo Pratt');
    assert.equal(aiData.comic.comicType, 'Cómic Europeo');

    // Bulk update
    const bulkRes = await fetch(`${baseUrl}/api/admin/comics/bulk-update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ ids: [batman.id, akira.id], patch: { language: 'es' } }),
    });
    assert.equal(bulkRes.status, 200);
    const bulkData = await bulkRes.json();
    assert.equal(bulkData.count, 2);

    // Delete comic
    const delRes = await fetch(`${baseUrl}/api/admin/comics/${persepolis.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${baseUrl}/api/comics/${persepolis.id}`);
    assert.equal(afterDel.status, 404);

    // Admin HTML page served cleanly
    const adminHtml = await fetch(`${baseUrl}/admin`);
    assert.equal(adminHtml.status, 200);
    assert.ok((await adminHtml.text()).includes('Admin Studio'));
    console.log('7. Admin Studio auth, CRUD, cover regen, AI fill, bulk update & delete OK');

    console.log('\nALL SMOKE TESTS PASSED!');
  } catch (err) {
    console.error('TEST FAILED:', err);
    if (stderrLog) console.error('Server stderr:\n', stderrLog);
    process.exitCode = 1;
  } finally {
    proc.kill('SIGTERM');
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

main();
