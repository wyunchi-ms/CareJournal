package com.carejournal.app;

import android.os.Bundle;
import android.graphics.Color;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;

import androidx.core.view.OneShotPreDrawListener;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private View startupOverlay;
    private boolean startupReady;
    private boolean startupIntroFinished;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(FolderImportPlugin.class);
        registerPlugin(BackupZipPlugin.class);
        registerPlugin(ImageStoragePlugin.class);
        registerPlugin(LanSyncPlugin.class);
        registerPlugin(SecureCloudCredentialsPlugin.class);
        registerPlugin(StartupPlugin.class);
        super.onCreate(savedInstanceState);

        WindowCompat.setDecorFitsSystemWindows(getWindow(), true);
        getWindow().setStatusBarColor(getColor(R.color.status_bar_background));
        getWindow().setNavigationBarColor(getColor(R.color.navigation_bar_background));

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(true);
        controller.setAppearanceLightNavigationBars(true);

        showStartupOverlay();
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void showStartupOverlay() {
        ViewGroup content = findViewById(android.R.id.content);
        FrameLayout overlay = new FrameLayout(this);
        overlay.setBackgroundColor(Color.rgb(247, 240, 232));
        overlay.setClickable(true);
        overlay.setFocusable(true);

        LinearLayout message = new LinearLayout(this);
        message.setOrientation(LinearLayout.VERTICAL);
        message.setGravity(Gravity.CENTER_HORIZONTAL);
        message.setTranslationY(-dp(52));

        ImageView icon = new ImageView(this);
        icon.setImageResource(R.mipmap.ic_launcher);
        icon.setAlpha(0f);
        icon.setScaleX(0.9f);
        icon.setScaleY(0.9f);
        message.addView(icon, new LinearLayout.LayoutParams(dp(92), dp(92)));

        ImageView slogan = new ImageView(this);
        slogan.setImageResource(R.drawable.splash_branding);
        slogan.setContentDescription("放化疗只是一时，愿康复如期而至。");
        slogan.setScaleType(ImageView.ScaleType.FIT_CENTER);
        slogan.setAlpha(0f);
        slogan.setTranslationY(dp(8));
        LinearLayout.LayoutParams sloganParams = new LinearLayout.LayoutParams(
            dp(300),
            dp(108)
        );
        sloganParams.topMargin = dp(18);
        message.addView(slogan, sloganParams);

        FrameLayout.LayoutParams messageParams = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.CENTER
        );
        overlay.addView(message, messageParams);
        content.addView(overlay, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        startupOverlay = overlay;
        OneShotPreDrawListener.add(overlay, () -> {
            DecelerateInterpolator easing = new DecelerateInterpolator();
            icon.animate()
                .alpha(1f)
                .scaleX(1f)
                .scaleY(1f)
                .setDuration(420)
                .setInterpolator(easing)
                .start();
            slogan.animate()
                .alpha(1f)
                .translationY(0f)
                .setStartDelay(140)
                .setDuration(400)
                .setInterpolator(easing)
                .withEndAction(() -> {
                    startupIntroFinished = true;
                    finishStartupIfReady();
                })
                .start();
        });
    }

    public void dismissStartupOverlay() {
        startupReady = true;
        finishStartupIfReady();
    }

    private void finishStartupIfReady() {
        View overlay = startupOverlay;
        if (overlay == null || !startupReady || !startupIntroFinished) return;
        startupOverlay = null;
        overlay.animate()
            .alpha(0f)
            .setDuration(200)
            .withEndAction(() -> {
                if (overlay.getParent() instanceof ViewGroup) {
                    ((ViewGroup) overlay.getParent()).removeView(overlay);
                }
            })
            .start();
    }
}
