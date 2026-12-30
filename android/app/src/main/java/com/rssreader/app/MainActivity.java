package com.rssreader.app;

import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private volatile boolean currentLightBars = true;

    private final class NativeSystemBarsBridge {
        @JavascriptInterface
        public void setLightBars(final boolean light) {
            currentLightBars = light;
            runOnUiThread(() -> applySystemBarsAppearance(light));
        }
    }

    @SuppressWarnings("deprecation")
    private void applySystemBarsAppearance(boolean light) {
        Window window = getWindow();
        if (window == null) return;
        View decor = window.getDecorView();

        // Direct WindowInsetsController call fixes androidx.core 1.19 Impl30 skipping
        // setSystemBarsAppearance when mWindow != null while APPEARANCE_CONTROLLED is set.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(light ? mask : 0, mask);
            }
        }

        int flags = decor.getSystemUiVisibility();
        int legacyMask = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        if (light) {
            flags |= legacyMask;
        } else {
            flags &= ~legacyMask;
        }
        decor.setSystemUiVisibility(flags);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        applySystemBarsAppearance(currentLightBars);
        getWindow().getDecorView().post(() -> applySystemBarsAppearance(currentLightBars));

        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView wv = this.bridge.getWebView();
            wv.addJavascriptInterface(new NativeSystemBarsBridge(), "NativeSystemBars");
            wv.setOverScrollMode(View.OVER_SCROLL_NEVER);
            wv.setVerticalScrollBarEnabled(false);
            wv.setHorizontalScrollBarEnabled(false);
            wv.setLayerType(View.LAYER_TYPE_HARDWARE, null);
            if (wv.getParent() instanceof View) {
                ((View) wv.getParent()).setOverScrollMode(View.OVER_SCROLL_NEVER);
            }
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applySystemBarsAppearance(currentLightBars);
        }
    }
}
