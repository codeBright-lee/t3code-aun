package expo.modules.t3aunloopback

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import android.util.Base64

class T3AunLoopbackModule : Module() {
  private val lifecycle = Any()
  private var server: LoopbackServer? = null

  override fun definition() = ModuleDefinition {
    Name("T3AunLoopback")
    Events("onSocket")

    AsyncFunction("start") { preferredPort: Int? ->
      synchronized(lifecycle) {
        check(server == null) { "AUN loopback is already running" }
        val listener = LoopbackServer(preferredPort ?: 0, object : LoopbackServer.Listener {
          override fun onOpen(id: Int) = report("open", id)
          override fun onData(id: Int, bytes: ByteArray) =
            report("data", id, Base64.encodeToString(bytes, Base64.NO_WRAP))
          override fun onEnd(id: Int) = report("end", id)
          override fun onClose(id: Int, error: String?) = report("close", id, error = error)
        })
        server = listener
        mapOf("port" to listener.port())
      }
    }

    AsyncFunction("stop") { stop() }

    AsyncFunction("write") { streamId: String, data: String, promise: Promise ->
      val active = synchronized(lifecycle) { server }
      if (active == null) {
        promise.reject("ERR_AUN_LOOPBACK_CLOSED", "AUN loopback is closed", null)
      } else {
        try {
          LoopbackServer.validateBase64(data)
          active.writeAsync(socketId(streamId), Base64.decode(data, Base64.NO_WRAP), completion(promise))
        } catch (_: IllegalArgumentException) {
          promise.reject("ERR_AUN_LOOPBACK_CHUNK", "Invalid AUN loopback chunk", null)
        }
      }
    }

    Function("ackRead") { streamId: String ->
      synchronized(lifecycle) { server }?.acknowledgeRead(socketId(streamId))
    }

    AsyncFunction("endOutput") { streamId: String, promise: Promise ->
      val active = synchronized(lifecycle) { server }
      if (active == null) {
        promise.reject("ERR_AUN_LOOPBACK_CLOSED", "AUN loopback is closed", null)
      } else {
        active.endAsync(socketId(streamId), completion(promise))
      }
    }

    AsyncFunction("close") { streamId: String ->
      synchronized(lifecycle) { server }?.closeSocket(socketId(streamId))
    }

    OnDestroy { stop() }
  }

  private fun socketId(value: String): Int =
    value.toIntOrNull()?.takeIf { it > 0 } ?: error("Invalid AUN loopback stream")

  private fun stop() {
    val active = synchronized(lifecycle) { server.also { server = null } }
    active?.close()
  }

  private fun completion(promise: Promise) = object : LoopbackServer.Completion {
    override fun complete() { promise.resolve(null) }
    override fun fail(message: String) {
      promise.reject("ERR_AUN_LOOPBACK_WRITE", message, null)
    }
  }

  private fun report(type: String, id: Int, data: String? = null, error: String? = null) {
    val event = mutableMapOf<String, Any>("type" to type, "streamId" to id.toString())
    if (data != null) event["data"] = data
    if (error != null) event["error"] = error
    runCatching { sendEvent("onSocket", event) }
  }
}
