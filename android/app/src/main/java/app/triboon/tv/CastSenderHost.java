package app.triboon.tv;

// Minimal host callbacks for CastSender so the Amazon Appstore build can swap in a zero-dependency
// stub without linking com.google.android.gms or com.google.android.datatransport.
interface CastSenderHost {
    void onCastStateChanged();
    void onCastPayload(String jsonPayload);
    void onCastError(String message);
    /** A TV was picked: what should it play? Null when the film was closed meanwhile. */
    String onCastWanted();
    /** The TV is about to start: hold this phone's player and say where the film is (seconds), or -1. */
    double onCastStarting(String device);
    /** The TV really plays now. */
    void onCastMediaLoaded();
    /** The TV never started: carry on here. */
    void onCastGaveUp();
}
