package app.triboon.tv;

// Minimal host callbacks for CastSender so the Amazon Appstore build can swap in a zero-dependency
// stub without linking com.google.android.gms or com.google.android.datatransport.
interface CastSenderHost {
    void onCastStateChanged();
    void onCastPayload(String jsonPayload);
    void onCastError(String message);
    void onCastMediaLoaded();
}
