package app.shadow.mobile;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        if (BuildConfig.SIDELOAD_UPDATES) registerPlugin(ShadowUpdatesPlugin.class);
        registerPlugin(ShadowDownloadPlugin.class);
        registerPlugin(ShadowCredentialsPlugin.class);
        registerPlugin(ShadowOfflinePlugin.class);
        registerPlugin(ShadowIrohPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
