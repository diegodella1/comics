# Keep JavaScriptInterface methods exposed to WebView
-keepclassmembers class com.diegodella.comics.ComicsWebBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface
-keepattributes *Annotation*
