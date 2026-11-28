package app.decom.phone;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.webkit.PermissionRequest;
import android.webkit.WebSettings;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

public class MainActivity extends BridgeActivity {
    private PermissionRequest pendingWebPermission;
    private ActivityResultLauncher<String[]> mediaPermLauncher;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        mediaPermLauncher = registerForActivityResult(
            new ActivityResultContracts.RequestMultiplePermissions(),
            result -> {
                PermissionRequest req = pendingWebPermission;
                pendingWebPermission = null;
                if (req == null) return;
                List<String> res = Arrays.asList(req.getResources());
                boolean ok = true;
                if (res.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                    ok &= ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                        == PackageManager.PERMISSION_GRANTED;
                }
                if (res.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) {
                    ok &= ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                        == PackageManager.PERMISSION_GRANTED;
                }
                if (ok) {
                    req.grant(req.getResources());
                } else {
                    req.deny();
                }
            }
        );

        super.onCreate(savedInstanceState);

        WebSettings s = getBridge().getWebView().getSettings();
        // Let the assistant's spoken reply play as soon as it arrives
        s.setMediaPlaybackRequiresUserGesture(false);

        // Fix Capacitor targetSdk 36 bug where requesting MODIFY_AUDIO_SETTINGS at runtime
        // returns false and causes BridgeWebChromeClient to deny WebView microphone capture.
        getBridge().getWebView().setWebChromeClient(new BridgeWebChromeClient(getBridge()) {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    List<String> resources = Arrays.asList(request.getResources());
                    List<String> needed = new ArrayList<>();
                    if (resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                        && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.RECORD_AUDIO)
                            != PackageManager.PERMISSION_GRANTED) {
                        needed.add(Manifest.permission.RECORD_AUDIO);
                    }
                    if (resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                        && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA)
                            != PackageManager.PERMISSION_GRANTED) {
                        needed.add(Manifest.permission.CAMERA);
                    }
                    if (needed.isEmpty()) {
                        request.grant(request.getResources());
                    } else {
                        if (pendingWebPermission != null) {
                            pendingWebPermission.deny();
                        }
                        pendingWebPermission = request;
                        mediaPermLauncher.launch(needed.toArray(new String[0]));
                    }
                });
            }
        });

        getWindow().setStatusBarColor(0xFF06070D);
        getWindow().setNavigationBarColor(0xFF06070D);

        // Prompt for microphone permission upfront on first launch so voice works immediately
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED) {
            mediaPermLauncher.launch(new String[] { Manifest.permission.RECORD_AUDIO });
        }
    }
}
