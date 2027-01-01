package app.triboon.tv;

import android.app.Activity;

// Zero-dependency Cast stub compiled ONLY into amazonRelease (Amazon Appstore / Fire OS).
// Keeps Fire TV APKs completely free of Google Play Services and Clearcut telemetry.
final class CastSender {
    private final CastSenderHost host;

    CastSender(Activity activity, CastSenderHost host) {
        this.host = host;
    }

    boolean hasDevices() { return false; }
    boolean isAvailable() { return false; }
    boolean isActive() { return false; }
    void startDiscovery() {}
    void stopDiscovery() {}
    void detachMediaListeners() {}
    void removeListeners() {}
    void handleRequest(String json) {
        if (host != null) host.onCastError("Casting is not available on this device");
    }
    void handleControl(String action) {}
    void handleStop() {}
    void cancelUnstarted() {}
}
