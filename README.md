<div align="center">

# COMICS — Archivo Gráfico, CoverFlow 3D & Web Reader

**Biblioteca web self-hosted y PWA de alto rendimiento para cómics, manga y novelas gráficas.**  
Zero npm dependencies · Node.js 22 + SQLite WAL + Workers Python persistentes · CoverFlow 3D a 60/120fps · Lector con 4 modos · Admin Studio con IA Vision.

[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite%20WAL-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![PWA](https://img.shields.io/badge/PWA-Offline%20First-e63b2e)](https://web.dev/progressive-web-apps/)
[![Zero Dependencies](https://img.shields.io/badge/npm%20deps-0-d4a259)](./package.json)

</div>

---

## Características principales

### Biblioteca y Exploración
- **Agrupación automática en colecciones apiladas** por **Series**, **Tipo de cómic**, **Héroe / Personaje**, **Autor**, **Arco / Saga**, **Editorial** o listado completo.
- **CoverFlow 3D a 60/120 fps**: física normalizada por `deltaTime`, `ResizeObserver`, iluminación por `opacity` (compositor-only), aura adaptativa al color dominante de cada portada, clic directo en la portada para abrir el lector, swipe táctil por eje (sin bloquear scroll vertical en tablets) y navegación con teclado/rueda.
- **Formatos soportados** (validación por firma binaria + páginas legibles):
  - **CBR** (RAR4, RAR5 y `.cbr` en contenedor ZIP con detección automática O(1))
  - **CBZ** (ZIP) · **CB7** (7-Zip) · **CBT** (TAR / GZ / BZ2 / XZ) · **PDF** · **EPUB**
- **Ingesta automática de metadatos embebidos**: lee `ComicInfo.xml`, `CoMet.xml`, `ComicBookInfo/1.0` (comentario ZIP), `EPUB OPF`, `PDF info` y heurística inteligente desde el nombre de archivo.
- **Subidas por bloques (chunked 16 MB)** con SHA-256 en streaming (evita duplicados sin releer el archivo y supera el límite de 100 MB de Cloudflare).
- **Descarga directa** del archivo original con soporte de reanudación HTTP `Range` (`206 Partial Content`).

### Lector Web Integrado (Desktop, Tablet & Mobile)
- **4 modos de lectura**:
  1. **Hoja 3D (`curl`)**: paso físico de página con reverso translúcido espejado, sombras/brillos sincronizados en GPU, arrastre 1:1 y giros interrumpibles.
  2. **Deslizar (`slide`)**: carrusel horizontal 1:1 ultra-liviano con inercia a 60/120 fps.
  3. **Scroll continuo (`scroll`)**: rollo vertical **virtualizado** con reciclaje de memoria (soporta omnibuses de 1,400+ páginas sin OOM en móviles/tablets), placeholders proporcionales y navegación por teclado.
  4. **Pliego doble (`spread`)**: vista de libro abierto con pliegue central y soporte **LTR / Manga RTL**.
- **Sin parpadeos**: pool reutilizable de nodos DOM, caché LRU de 10 páginas pre-decodificadas con `img.decode()`, prefetch escalonado con prioridades y slider con debounce.
- **PWA Offline**: descarga cómics completos en segundo plano desde el Service Worker para leer sin internet, incluso en iOS Safari y Android.

### Admin Studio (`/admin`) + Autocompletado con IA
- **Autenticación segura**: contraseñas con `scrypt` (`timingSafeEqual`), cookies `HttpOnly; SameSite=Strict`, protección anti fuerza bruta por IP y asistente de configuración inicial en el primer acceso a `/admin`.
- **CRUD completo**: subir, buscar, filtrar incompletos, editar cada campo de metadatos (con autocompletado de series/héroes/autores existentes), **cambiar y regenerar la página de portada**, edición en lote y borrado limpio (base de datos + archivo + portada + caché).
- **✨ Llenar con AI (individual y en lote)**:
  - Envía la **portada real (Vision)** + nombre de archivo + taxonomía actual de tu biblioteca para mantener nombres consistentes de series y héroes.
  - Compatible con **Google Gemini**, **OpenAI**, **Anthropic Claude**, **OpenRouter**, **Groq** y **Ollama / cualquier endpoint OpenAI-compatible**.
  - Incluye **respaldo local sin API key** (reglas de cómics + Wikipedia API) que funciona desde el minuto uno.
  - Permite previsualizar los campos sugeridos con resaltado antes de guardar o ejecutar en lote sobre toda la biblioteca.

---

## Arquitectura y rendimiento

```mermaid
flowchart LR
    Client["Browser / PWA\n(CoverFlow 3D + Reader + SW)"]
    CF["Cloudflare Tunnel\n(HTTPS / HTTP3)"]
    Node["Node.js 22 Server\n(Brotli/Gzip + Streaming + LRU Cache)"]
    SQLite[("SQLite WAL\n(Comics, Sessions, Settings)")]
    Pool["Python Worker Pool (x2)\n(libarchive + ZipFile LRU + Pillow)"]
    AI["AI Enrichment Engine\n(Gemini / OpenAI / Claude / Local)"]

    Client <--> CF <--> Node
    Node <--> SQLite
    Node <-->|"JSON-lines streaming\n(Batch CBR + O(1) CBZ)"| Pool
    Node <-->|"Vision Cover + Metadata"| AI
```

### Cómo acelera archivos CBR/CBZ gigantes (1 GB+)
- **Pool persistente de workers Python** (elimina el arranque de proceso por página) con cola de prioridades (`high` lectura en vivo / `low` prefetch y descargas offline).
- **Manifest de páginas cacheado (`manifest.json`)**: el índice ordenado de imágenes se construye una única vez.
- **Extracción CBR por bloques en 1 sola pasada con streaming**: al pedir la página `N` de un RAR, extrae un bloque contiguo (8–12 páginas) en una única pasada secuencial y **entrega la página `N` ni bien toca disco** mientras el resto del bloque termina en segundo plano.
- **Detección mágica O(1)**: los `.cbr` que internamente son ZIP mantienen su `ZipFile` abierto en un LRU y saltan a cualquier página en ~200 ms.
- **Buckets responsivos (`?w=1200|1800|2400`)** + JPEG acelerado (`libjpeg-turbo`) + `Cache-Control: immutable` + compresión Brotli/Gzip en estáticos y JSON.

### Benchmarks reales (hardware ARM/mini-PC 4 cores + eMMC)

| Archivo real | Operación | Tiempo medido |
|---|---|---|
| **Animal Man** (451 MB RAR4, 375 págs) | Apertura en frío pág. 0 (incluye manifest + inicio de bloque) | **1,041 ms** |
| **Animal Man** (451 MB RAR4, 375 págs) | Salto en caliente a pág. 50 | **234 ms** |
| **Animal Man** (451 MB RAR4, 375 págs) | Páginas siguientes del bloque cacheado | **~4 ms** |
| **JLI Omnibus Vol. 3** (1.59 GB ZIP-CBR, 1,423 págs) | Salto en frío a pág. 1000 | **360 ms** |
| **JLI Omnibus Vol. 3** (1.59 GB ZIP-CBR, 1,423 págs) | Salto en caliente a pág. 1200 | **199 ms** |

---

## Requisitos e instalación

### Dependencias del sistema
- **Node.js 22+** (usa `node:sqlite` nativo — **0 paquetes npm**)
- **Python 3.10+** con `Pillow` y `python3-libarchive-c`
- Opcionales para CB7 y PDF: `p7zip-full` (`7z`) y `poppler-utils` (`pdfinfo`, `pdftoppm`)

```bash
# Debian / Ubuntu / Raspberry Pi OS
sudo apt update
sudo apt install -y python3-pil python3-libarchive-c p7zip-full poppler-utils
```

### Arranque local

```bash
git clone https://github.com/diegodella1/comics.git
cd comics
cp .env.example .env   # Opcional: configurar variables de entorno
npm start
```

- Biblioteca pública: `http://127.0.0.1:3491`
- Admin Studio: `http://127.0.0.1:3491/admin`

### Verificación y tests

```bash
npm run check   # Verifica sintaxis JS (Node) y Python (py_compile)
npm test        # Suite end-to-end: formatos, metadatos, duplicados, lector, Admin & AI
```

---

## Atajos de teclado

| Contexto | Tecla | Acción |
|---|---|---|
| Biblioteca | `1` `2` `3` `4` | Cambiar vista (Biblioteca / CoverFlow / Offline / Lista) |
| Biblioteca | `/` | Enfocar buscador |
| CoverFlow | `←` `→` / `Enter` | Navegar portadas / Abrir lector |
| CoverFlow | `Shift + Rueda` | Desplazar carrusel con rueda vertical |
| Lector | `←` `→` / `Espacio` | Página anterior / siguiente (o scroll en modo Scroll) |
| Lector | `↑` `↓` / `RePág` `AvPág` | Scroll vertical en modo Scroll o ajuste Ancho/Original |
| Lector | `D` / `M` / `W` | Cambiar modo / Dirección LTR-RTL / Ajuste Alto-Ancho-Original |
| Lector | `+` `-` `0` / `F` / `Esc` | Zoom / Pantalla completa / Salir |

---

## API principal

| Método | Ruta | Descripción |
|---|---|---|
| `GET` | `/api/comics` | Catálogo filtrado/ordenado + facetas cacheadas |
| `GET` | `/api/comics/:id/pages/:n?w=1800` | Página optimizada e inmutable (`1200` / `1800` / `2400`) |
| `GET` | `/api/comics/:id/download` | Archivo original con soporte `Range` (`206`) |
| `POST` | `/api/uploads/init` · `PUT .../chunk` · `POST .../complete` | Subida por bloques con SHA-256 en streaming |
| `POST` | `/api/admin/setup` · `/api/admin/login` · `/api/admin/logout` | Autenticación de Admin Studio |
| `PATCH` / `DELETE` | `/api/admin/comics/:id` | Editar metadatos (y regenerar portada) o eliminar cómic |
| `POST` | `/api/admin/comics/:id/ai-fill` | Autocompletar metadatos con IA (Vision + taxonomía) |
| `POST` | `/api/admin/comics/bulk-update` | Edición masiva en lote |
| `GET` / `PUT` / `POST` | `/api/admin/ai-settings` · `/api/admin/ai-test` | Configurar y probar proveedor de IA |

---

## Despliegue en producción (`systemd` + Cloudflare Tunnel)

El proyecto incluye [comics.service](./comics.service) y el instalador [scripts/install_host.py](./scripts/install_host.py):

```bash
sudo python3 scripts/install_host.py
# Reiniciar tras actualizar:
sudo systemctl restart comics.service
```

Los datos persistentes viven en `data/` (`comics.sqlite`, `files/`, `covers/`, `cache/`, `tmp/`) y están excluidos del repositorio vía `.gitignore`.

---

## App Android (APK · LineageOS & Tablets)

Cliente nativo en Kotlin ubicado en [`android/`](./android/README.md), sin dependencias de Google Play Services (compatible con Android 7.0+ y LineageOS):

- **Descarga directa del APK:** [comics-latest.apk](https://github.com/diegodella1/comics/releases/latest/download/comics-latest.apk) (ver [Releases](https://github.com/diegodella1/comics/releases))
- **Modo Full-Full para tablet (sin menús):** aprovecha el 100% de la pantalla de punta a punta (sin barras de Android ni menús visibles). Deslizá desde el borde superior/inferior o tocá con 2 dedos para desplegar y ocultar el menú en cualquier momento.
- Conecta a cualquier servidor self-hosted (HTTPS / Cloudflare Tunnel o HTTP en LAN/Tailscale).
- Almacenamiento offline persistente en `filesDir/offline_store/`, modo inmersivo, pantalla siempre encendida al leer, paso de página con teclas de volumen y subida/descarga nativa de archivos.

---

## Estructura del proyecto

```text
├── server.mjs              # Servidor HTTP, compresión, uploads streaming y API Admin/Biblioteca
├── lib/
│   ├── db.mjs              # SQLite WAL, prepared statements, caché de facetas y settings
│   ├── comics.mjs          # Pool de workers Python, cola con prioridad, batching CBR y LRU
│   ├── ai.mjs              # Motor multi-proveedor IA (Vision) + fallback local/Wikipedia
│   └── auth.mjs            # scrypt, tokens SHA-256, cookies HttpOnly y CSRF same-origin
├── scripts/
│   ├── comic_tool.py       # Worker persistente: inspect, batch_pages, cover regen, PDF/RAR/ZIP
│   └── install_host.py     # Instalación de systemd + Cloudflare Tunnel
├── public/
│   ├── index.html          # App principal PWA
│   ├── admin.html          # Admin Studio (/admin)
│   ├── app.js              # Biblioteca agrupada, búsqueda y subidas
│   ├── coverflow.js        # Motor CoverFlow 3D 60/120fps
│   ├── reader.js           # Lector 4 modos (Hoja 3D, Deslizar, Scroll virtualizado, Pliego)
│   ├── admin.js            # Lógica de Admin Studio, edición en lote y "Llenar con AI"
│   ├── offline.js          # Gestor de descargas offline y PWA install prompt
│   ├── sw.js               # Service Worker (SWR app shell + offline-first + LRU runtime)
│   └── styles.css          # Sistema de diseño oscuro editorial + responsive tablet/mobile
├── android/                # App nativa Kotlin para Android / LineageOS (APK)
└── tests/
    └── smoke.mjs           # Suite end-to-end (formatos, lector, admin, IA y borrado)
```
