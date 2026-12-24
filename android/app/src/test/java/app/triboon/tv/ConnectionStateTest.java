package app.triboon.tv;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ConnectionStateTest {
    @Test public void noNetworkOnlyWhenNothingAnswered() {
        assertEquals(ConnectionState.Kind.NO_NETWORK, ConnectionState.classify(false, ConnectionState.NO_ANSWER));
        assertEquals(ConnectionState.Kind.NOT_ANSWERING, ConnectionState.classify(true, ConnectionState.NO_ANSWER));
        // An answer proves there is a network, whatever Android reports.
        assertEquals(ConnectionState.Kind.STARTING, ConnectionState.classify(false, 502));
    }

    @Test public void startingNeedsAProxyThatIsUp() {
        for (int status : new int[] {502, 503, 504}) {
            assertEquals(ConnectionState.Kind.STARTING, ConnectionState.classify(true, status));
        }
        for (int status : new int[] {404, 500, 521, 522, 530}) {
            assertEquals(ConnectionState.Kind.NOT_ANSWERING, ConnectionState.classify(true, status));
        }
    }

    @Test public void onlyAMissingServerReplacesThePage() {
        for (int status : new int[] {404, 500, 502, 503, 504, 521, 530}) {
            assertTrue("" + status, ConnectionState.serverIsAway(status));
        }
        for (int status : new int[] {200, 302, 304, 401, 403, 429}) {
            assertFalse("" + status, ConnectionState.serverIsAway(status));
        }
    }
}
