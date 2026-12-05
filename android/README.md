# COMICS — App Android (LineageOS & Tablets)

Cliente nativo Android en Kotlin para tu servidor self-hosted de **COMICS**. Diseñado sin dependencias de Google Play Services (100% compatible con **LineageOS** puro, microG y tablets Android 7.0+).

## Funcionalidades

- **Conexión flexible**: soporta Cloudflare Tunnel / HTTPS, dominios propios y servidores en red local HTTP (`http://192.168.x.x:3491`) o Tailscale, con prueba de conexión e historial de servidores recientes.
- **Experiencia COMICS completa**: reutiliza CoverFlow 3D a 60/120 fps, los 4 modos de lectura (Hoja 3D, Deslizar, Scroll virtualizado y Pliego doble) y Admin Studio (`/admin`).
- **Offline persistente en almacenamiento Android**: intercepta y guarda las páginas y portadas descargadas offline en `filesDir/offline_store/` (no se borran por cuota del navegador y funciona incluso con servidores HTTP en LAN). Incluye copia de respaldo del App Shell para abrir y leer tus cómics descargados aun en modo avión.
- **Extras nativos para tablet**:
  - **Pantalla completa inmersiva** automática al abrir el lector.
  - **Mantener pantalla encendida** (`FLAG_KEEP_SCREEN_ON`) mientras leés.
  - **Teclas de volumen** para pasar página (`Vol−` avanza, `Vol+` retrocede), configurable desde Ajustes Android.
  - **Botón atrás inteligente**: cierra menús, lector, modales y colecciones en orden antes de salir.
  - **Subida y descarga nativa** de archivos `.cbr`, `.cbz`, `.cb7`, `.cbt`, `.pdf` y `.epub`.
  - **Ajustes Android** accesibles desde el botón de dispositivo en la barra superior de la app.

## Compilar el APK

Requisitos: JDK 17 y Android SDK (API 35).

```bash
cd android
./gradlew assembleRelease
```

El APK compilado queda en:
- `android/app/build/outputs/apk/release/app-release.apk`
- `android/app/build/outputs/apk/debug/app-debug.apk` (con `./gradlew assembleDebug`)

## Instalar en tu tablet con LineageOS

1. **Por cable USB (ADB):**
   ```bash
   adb install -r android/app/build/outputs/apk/release/app-release.apk
   ```
2. **Directo en la tablet:** copiá el `.apk` a la tablet (USB, Syncthing, LocalSend, navegador, etc.) y abrilo desde el gestor de archivos (permitiendo instalar apps desde esa fuente).
