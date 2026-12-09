package expo.modules.t3aunloopback;

import java.io.InputStream;
import java.net.Socket;
import java.util.Arrays;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

public final class LoopbackServerTest {
  private static final class Event {
    final String kind;
    final int id;
    final byte[] bytes;
    Event(String kind, int id, byte[] bytes) {
      this.kind = kind;
      this.id = id;
      this.bytes = bytes;
    }
  }

  private static final class Events implements LoopbackServer.Listener {
    final BlockingQueue<Event> queue = new LinkedBlockingQueue<>();
    public void onOpen(int id) { queue.add(new Event("open", id, null)); }
    public void onData(int id, byte[] bytes) { queue.add(new Event("data", id, bytes)); }
    public void onEnd(int id) { queue.add(new Event("end", id, null)); }
    public void onClose(int id, String error) { queue.add(new Event(error == null ? "close" : "error", id, null)); }
    Event take(String expected) throws Exception {
      Event event = queue.poll(3, TimeUnit.SECONDS);
      check(event != null && event.kind.equals(expected), "Expected event: " + expected);
      return event;
    }
  }

  private static void check(boolean value, String message) {
    if (!value) throw new AssertionError(message);
  }

  private static byte[] read(InputStream input, int length) throws Exception {
    byte[] bytes = new byte[length];
    int count = 0;
    while (count < length) {
      int next = input.read(bytes, count, length - count);
      if (next < 0) throw new AssertionError("Unexpected EOF");
      count += next;
    }
    return bytes;
  }

  private static void forwardsChunksWithoutWaitingForEndAndPreservesHalfClose() throws Exception {
    Events events = new Events();
    try (LoopbackServer server = new LoopbackServer(0, events);
         Socket client = new Socket("127.0.0.1", server.port())) {
      client.setSoTimeout(1500);
      Event open = events.take("open");
      byte[] first = new byte[] {0, 1, 2, (byte) 255};
      client.getOutputStream().write(first);
      client.getOutputStream().flush();
      check(events.queue.isEmpty(), "Read must wait for open acknowledgement");
      server.acknowledgeOpen(open.id);
      Event data = events.take("data");
      check(Arrays.equals(first, data.bytes), "Binary request bytes changed");
      server.write(open.id, new byte[] {6, 7, (byte) 254});
      check(Arrays.equals(new byte[] {6, 7, (byte) 254}, read(client.getInputStream(), 3)),
        "Response chunk must reach the client before stream end");
      server.acknowledgeRead(open.id);
      client.shutdownOutput();
      events.take("end");
      server.write(open.id, new byte[] {9});
      check(client.getInputStream().read() == 9, "Read EOF must not close response side");
      server.end(open.id);
      check(client.getInputStream().read() == -1, "Expected response EOF");
      events.take("close");
    }
  }

  private static void appliesReadBackpressureAndReleasesBlockedReadsWhenStopped() throws Exception {
    Events events = new Events();
    LoopbackServer server = new LoopbackServer(0, events);
    try (Socket client = new Socket("127.0.0.1", server.port())) {
      client.setSoTimeout(1500);
      Event open = events.take("open");
      server.acknowledgeOpen(open.id);
      client.getOutputStream().write(new byte[] {1});
      Event first = events.take("data");
      check(first.bytes.length == 1, "Unexpected first chunk");
      client.getOutputStream().write(new byte[] {2});
      // Even an immediately queued acknowledgement cannot over-admit another chunk.
      check(events.queue.poll(150, TimeUnit.MILLISECONDS) == null,
        "Second chunk was read without consumption acknowledgement");
      server.acknowledgeRead(open.id);
      check(events.take("data").bytes[0] == 2, "Second chunk was not resumed");
      server.close();
      check(client.getInputStream().read() == -1, "Stop must close blocked sockets");
    } finally {
      server.close();
    }
  }

  private static void keepsSocketIdsSeparateAndRejectsOversizedWrites() throws Exception {
    Events events = new Events();
    try (LoopbackServer server = new LoopbackServer(0, events);
         Socket a = new Socket("127.0.0.1", server.port());
         Socket b = new Socket("127.0.0.1", server.port())) {
      int one = events.take("open").id;
      int two = events.take("open").id;
      check(one != two, "Socket ids must be unique");
      boolean rejected = false;
      try {
        server.write(one, new byte[LoopbackServer.MAX_CHUNK_BYTES + 1]);
      } catch (IllegalArgumentException expected) {
        rejected = true;
      }
      check(rejected, "Oversized native write was accepted");
      server.closeSocket(one);
      check(a.getInputStream().read() == -1, "Closing one socket failed");
      server.acknowledgeOpen(two);
      b.getOutputStream().write(new byte[] {3});
      Event event;
      do { event = events.queue.poll(3, TimeUnit.SECONDS); } while (event != null && event.kind.equals("close"));
      check(event != null && event.id == two && event.bytes[0] == 3, "Other socket was affected");
    }
  }

  private static void keepsParallelEnvironmentListenersIndependent() throws Exception {
    Events peer239 = new Events();
    Events peer246 = new Events();
    LoopbackServer route239 = new LoopbackServer(0, peer239);
    LoopbackServer route246 = new LoopbackServer(0, peer246);
    try (Socket client239 = new Socket("127.0.0.1", route239.port());
         Socket client246 = new Socket("127.0.0.1", route246.port())) {
      Event socket239 = peer239.take("open");
      Event socket246 = peer246.take("open");
      route239.close();
      check(client239.getInputStream().read() == -1, "Stopping one environment left its socket open");

      route246.acknowledgeOpen(socket246.id);
      client246.getOutputStream().write(new byte[] {42});
      Event data = peer246.take("data");
      check(data.id == socket246.id && data.bytes[0] == 42,
        "Stopping another environment affected its socket");
      check(socket239.id != socket246.id, "Parallel routes reused a socket id");
    } finally {
      route239.close();
      route246.close();
    }
  }

  private static void rebindsOnlyRequestedLoopbackPort() throws Exception {
    Events events = new Events();
    LoopbackServer server = new LoopbackServer(0, events);
    int port = server.port();
    server.close();
    try (LoopbackServer restored = new LoopbackServer(port, new Events())) {
      check(restored.port() == port, "Stored environment port changed");
    }
  }

  private static void neverReusesAnIdentifierAfterRestart() throws Exception {
    Events first = new Events();
    int oldId;
    try (LoopbackServer server = new LoopbackServer(0, first);
         Socket client = new Socket("127.0.0.1", server.port())) {
      check(client.isConnected(), "First socket did not connect");
      oldId = first.take("open").id;
    }
    Events second = new Events();
    try (LoopbackServer server = new LoopbackServer(0, second);
         Socket client = new Socket("127.0.0.1", server.port())) {
      check(client.isConnected(), "Second socket did not connect");
      check(second.take("open").id != oldId, "A late native callback can alias a new socket");
    }
  }

  private static void validatesAndCompletesNativeWrites() throws Exception {
    Events events = new Events();
    try (LoopbackServer server = new LoopbackServer(0, events);
         Socket client = new Socket("127.0.0.1", server.port())) {
      client.setSoTimeout(1500);
      int id = events.take("open").id;
      BlockingQueue<String> writes = new LinkedBlockingQueue<>();
      LoopbackServer.Completion completion = new LoopbackServer.Completion() {
        public void complete() { writes.add("done"); }
        public void fail(String message) { writes.add("failed"); }
      };
      LoopbackServer.validateBase64("AQIDBA==");
      server.writeAsync(id, new byte[] {1,2,3,4}, completion);
      check("done".equals(writes.poll(3, TimeUnit.SECONDS)), "Write was not confirmed");
      check(Arrays.equals(new byte[] {1,2,3,4}, read(client.getInputStream(), 4)), "Native write changed bytes");
      boolean invalid = false;
      try { LoopbackServer.validateBase64("not%base64"); }
      catch (IllegalArgumentException expected) { invalid = true; }
      check(invalid, "Invalid Base64 was accepted");
      String oversized = java.util.Base64.getEncoder().encodeToString(new byte[LoopbackServer.MAX_CHUNK_BYTES + 1]);
      boolean tooLarge = false;
      try { LoopbackServer.validateBase64(oversized); }
      catch (IllegalArgumentException expected) { tooLarge = true; }
      check(tooLarge, "Oversized Base64 was accepted");
      server.endAsync(id, completion);
      check("done".equals(writes.poll(3, TimeUnit.SECONDS)), "Native EOF was not confirmed");
      check(client.getInputStream().read() == -1, "Native EOF was not delivered");
    }
  }

  private static void rejectsConnectionsPastLimit() throws Exception {
    Events events = new Events();
    java.util.List<Socket> clients = new java.util.ArrayList<>();
    try (LoopbackServer server = new LoopbackServer(0, events)) {
      for (int i = 0; i < LoopbackServer.MAX_CONNECTIONS; i++) {
        clients.add(new Socket("127.0.0.1", server.port()));
        events.take("open");
      }
      try (Socket refused = new Socket("127.0.0.1", server.port())) {
        refused.setSoTimeout(1500);
        check(refused.getInputStream().read() == -1, "Connection limit was not enforced");
      }
    } finally {
      for (Socket client : clients) client.close();
    }
  }

  public static void main(String[] args) throws Exception {
    forwardsChunksWithoutWaitingForEndAndPreservesHalfClose();
    appliesReadBackpressureAndReleasesBlockedReadsWhenStopped();
    keepsSocketIdsSeparateAndRejectsOversizedWrites();
    keepsParallelEnvironmentListenersIndependent();
    rebindsOnlyRequestedLoopbackPort();
    neverReusesAnIdentifierAfterRestart();
    validatesAndCompletesNativeWrites();
    rejectsConnectionsPastLimit();
    System.out.println("LoopbackServer: 8 integration checks passed.");
  }
}
