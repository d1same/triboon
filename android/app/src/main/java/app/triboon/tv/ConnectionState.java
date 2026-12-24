package app.triboon.tv;

/** Which connection screen fits a page that did not open. Pure, so the rules are unit tested. */
final class ConnectionState {
    enum Kind { NO_NETWORK, NOT_ANSWERING, STARTING }

    static final int NO_ANSWER = 0;

    private ConnectionState() {}

    /**
     * True when an HTTP answer means Triboon itself did not answer: a proxy or tunnel in front of it
     * did (502-504, Cloudflare 520-530), or a router that lost the container (Traefik says 404).
     * 401/403 stay with the page: a login wall in front of the server is the user's own setup.
     */
    static boolean serverIsAway(int httpStatus) {
        return httpStatus == 404 || httpStatus >= 500;
    }

    /**
     * hasNetwork means "a network is connected", never "the internet works": a server in the house
     * must still open while the internet is down.
     */
    static Kind classify(boolean hasNetwork, int httpStatus) {
        if (httpStatus >= 502 && httpStatus <= 504) return Kind.STARTING;
        if (httpStatus == NO_ANSWER && !hasNetwork) return Kind.NO_NETWORK;
        return Kind.NOT_ANSWERING;
    }
}
