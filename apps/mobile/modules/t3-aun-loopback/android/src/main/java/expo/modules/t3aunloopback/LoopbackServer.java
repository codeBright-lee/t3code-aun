package expo.modules.t3aunloopback;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.ArrayList;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

public final class LoopbackServer implements AutoCloseable {
  public static final int MAX_CHUNK_BYTES = 16 * 1024;
  public static final int MAX_CONNECTIONS = 64;
  private static final int MAX_ENCODED_BYTES = ((MAX_CHUNK_BYTES + 2) / 3) * 4;

  public interface Listener {
    void onOpen(int id);
    void onData(int id, byte[] bytes);
    void onEnd(int id);
    void onClose(int id, String error);
  }

  public interface Completion {
    void complete();
    void fail(String message);
  }

  private final ServerSocket server;
  private final Listener listener;
  private final Map<Integer, Connection> connections = new ConcurrentHashMap<>();
  // IDs cross listener lifetimes so a late JS/native callback cannot write into a new socket.
  private static final AtomicInteger NEXT_ID = new AtomicInteger();
  private final AtomicBoolean closed = new AtomicBoolean();
  private final ThreadPoolExecutor writers = new ThreadPoolExecutor(
    MAX_CONNECTIONS, MAX_CONNECTIONS, 30, TimeUnit.SECONDS,
    new ArrayBlockingQueue<>(MAX_CONNECTIONS),
    action -> daemon(action, "t3-aun-write")
  );

  public LoopbackServer(int preferredPort, Listener listener) throws IOException {
    if (preferredPort < 0 || preferredPort > 65535) {
      throw new IllegalArgumentException("Invalid loopback port");
    }
    this.listener = listener;
    server = new ServerSocket();
    try {
      server.setReuseAddress(true);
      server.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), preferredPort), MAX_CONNECTIONS);
    } catch (IOException error) {
      server.close();
      throw error;
    }
    writers.allowCoreThreadTimeOut(true);
    daemon(this::accept, "t3-aun-accept").start();
  }

  public int port() {
    return server.getLocalPort();
  }

  private static Thread daemon(Runnable action, String name) {
    Thread thread = new Thread(action, name);
    thread.setDaemon(true);
    return thread;
  }

  private void accept() {
    while (!closed.get()) {
      Socket socket;
      try {
        socket = server.accept();
        socket.setTcpNoDelay(true);
      } catch (IOException error) {
        break;
      }
      Connection connection;
      synchronized (connections) {
        if (closed.get() || connections.size() >= MAX_CONNECTIONS) {
          try { socket.close(); } catch (IOException ignored) {}
          continue;
        }
        int id = NEXT_ID.incrementAndGet();
        connection = new Connection(id, socket);
        connections.put(id, connection);
      }
      daemon(() -> read(connection), "t3-aun-read").start();
    }
  }

  private void read(Connection connection) {
    try {
      CompletableFuture<Void> opening = connection.gate();
      listener.onOpen(connection.id);
      opening.get(30, TimeUnit.SECONDS);
      byte[] buffer = new byte[MAX_CHUNK_BYTES];
      while (!connection.socket.isClosed()) {
        int size = connection.socket.getInputStream().read(buffer);
        if (size == -1) {
          connection.inputEnded = true;
          listener.onEnd(connection.id);
          if (connection.outputEnded) closeSocket(connection.id);
          return;
        }
        if (size == 0) continue;
        byte[] bytes = java.util.Arrays.copyOf(buffer, size);
        CompletableFuture<Void> consumed = connection.gate();
        listener.onData(connection.id, bytes);
        consumed.get();
      }
    } catch (Exception error) {
      closeSocket(connection.id,
        !connection.socket.isClosed() && !closed.get() ? "Loopback stream failed" : null);
    }
  }

  public void acknowledgeOpen(int id) {
    acknowledgeRead(id);
  }

  public void acknowledgeRead(int id) {
    Connection connection = connections.get(id);
    if (connection == null) return;
    CompletableFuture<Void> gate;
    synchronized (connection) {
      gate = connection.consumed;
      connection.consumed = null;
    }
    if (gate != null) gate.complete(null);
  }

  public void write(int id, byte[] bytes) throws IOException {
    if (bytes.length > MAX_CHUNK_BYTES) throw new IllegalArgumentException("Loopback chunk is too large");
    Connection connection = requireConnection(id);
    if (connection.outputEnded) throw new IOException("Loopback output has ended");
    synchronized (connection.outputLock) {
      OutputStream output = connection.socket.getOutputStream();
      output.write(bytes);
      output.flush();
    }
  }

  public static void validateBase64(String encoded) {
    int length = encoded.length();
    if (length > MAX_ENCODED_BYTES) {
      throw new IllegalArgumentException("Loopback chunk is too large");
    }
    if (length % 4 != 0) {
      throw new IllegalArgumentException("Invalid loopback chunk");
    }
    int padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
    if (length / 4 * 3 - padding > MAX_CHUNK_BYTES) {
      throw new IllegalArgumentException("Loopback chunk is too large");
    }
    for (int index = 0; index < length - padding; index++) {
      char value = encoded.charAt(index);
      if (!(value >= 'A' && value <= 'Z' || value >= 'a' && value <= 'z' ||
            value >= '0' && value <= '9' || value == '+' || value == '/')) {
        throw new IllegalArgumentException("Invalid loopback chunk");
      }
    }
  }

  public void writeAsync(int id, byte[] bytes, Completion completion) {
    if (bytes.length > MAX_CHUNK_BYTES) {
      completion.fail("Loopback chunk is too large");
      return;
    }
    submit(id, completion, () -> write(id, bytes));
  }

  public void endAsync(int id, Completion completion) {
    submit(id, completion, () -> end(id));
  }

  private void submit(int id, Completion completion, WriteOperation operation) {
    Connection connection = connections.get(id);
    if (connection == null || !connection.writing.compareAndSet(false, true)) {
      completion.fail("Loopback stream is closed or already writing");
      return;
    }
    try {
      writers.execute(() -> {
        try {
          operation.run();
          connection.writing.set(false);
          completion.complete();
        } catch (Exception error) {
          connection.writing.set(false);
          closeSocket(id, "Loopback write failed");
          completion.fail("Loopback write failed");
        }
      });
    } catch (RejectedExecutionException busy) {
      connection.writing.set(false);
      closeSocket(id);
      completion.fail("Loopback writer capacity exceeded");
    }
  }

  public void end(int id) throws IOException {
    Connection connection = requireConnection(id);
    synchronized (connection.outputLock) {
      if (!connection.outputEnded) {
        connection.outputEnded = true;
        connection.socket.shutdownOutput();
      }
    }
    if (connection.inputEnded) closeSocket(id);
  }

  private Connection requireConnection(int id) throws IOException {
    Connection connection = connections.get(id);
    if (connection == null) throw new IOException("Loopback stream is closed");
    return connection;
  }

  public void closeSocket(int id) { closeSocket(id, null); }

  private void closeSocket(int id, String error) {
    Connection connection;
    synchronized (connections) {
      connection = connections.remove(id);
    }
    if (connection == null) return;
    try { connection.socket.close(); } catch (IOException ignored) {}
    synchronized (connection) {
      if (connection.consumed != null) {
        connection.consumed.completeExceptionally(new IOException("Loopback stream closed"));
        connection.consumed = null;
      }
    }
    listener.onClose(id, error);
  }

  @Override public void close() {
    if (!closed.compareAndSet(false, true)) return;
    try { server.close(); } catch (IOException ignored) {}
    for (Integer id : new ArrayList<>(connections.keySet())) closeSocket(id);
    writers.shutdownNow();
  }

  private interface WriteOperation {
    void run() throws IOException;
  }

  private static final class Connection {
    final int id;
    final Socket socket;
    final Object outputLock = new Object();
    final AtomicBoolean writing = new AtomicBoolean();
    volatile boolean inputEnded;
    volatile boolean outputEnded;
    CompletableFuture<Void> consumed;

    Connection(int id, Socket socket) {
      this.id = id;
      this.socket = socket;
    }

    synchronized CompletableFuture<Void> gate() throws IOException {
      if (socket.isClosed()) throw new IOException("Loopback stream closed");
      consumed = new CompletableFuture<>();
      return consumed;
    }
  }
}
