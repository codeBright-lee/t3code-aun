package expo.modules.t3aunloopback

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import android.util.Base64

class T3AunLoopbackModule : Module() {
  private val lifecycle = Any()
  private val servers = mutableMapOf<String, LoopbackServer>()

  override fun definition() = ModuleDefinition {
    Name("T3AunLoopback")
    Events("onSocket")

    AsyncFunction("start") { routeId: String, preferredPort: Int? ->
      synchronized(lifecycle) {
        requireRouteId(routeId)
        check(!servers.containsKey(routeId)) { "AUN route is already running" }
        val listener = LoopbackServer(preferredPort ?: 0, object : LoopbackServer.Listener {
          override fun onOpen(id: Int) = report(routeId, "open", id)
          override fun onData(id: Int, bytes: ByteArray) =
            report(routeId, "data", id, Base64.encodeToString(bytes, Base64.NO_WRAP))
          override fun onEnd(id: Int) = report(routeId, "end", id)
          override fun onClose(id: Int, error: String?) = report(routeId, "close", id, error = error)
        })
        servers[routeId] = listener
        mapOf("port" to listener.port())
      }
    }

    AsyncFunction("stop") { routeId: String -> stop(routeId) }

    AsyncFunction("write") { routeId: String, streamId: String, data: String, promise: Promise ->
      val active = synchronized(lifecycle) { servers[routeId] }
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

    Function("ackRead") { routeId: String, streamId: String ->
      synchronized(lifecycle) { servers[routeId] }?.acknowledgeRead(socketId(streamId))
    }

    AsyncFunction("endOutput") { routeId: String, streamId: String, promise: Promise ->
      val active = synchronized(lifecycle) { servers[routeId] }
      if (active == null) {
        promise.reject("ERR_AUN_LOOPBACK_CLOSED", "AUN loopback is closed", null)
      } else {
        active.endAsync(socketId(streamId), completion(promise))
      }
    }

    AsyncFunction("close") { routeId: String, streamId: String ->
      synchronized(lifecycle) { servers[routeId] }?.closeSocket(socketId(streamId))
    }

    OnDestroy { stopAll() }
  }

  private fun socketId(value: String): Int =
    value.toIntOrNull()?.takeIf { it > 0 } ?: error("Invalid AUN loopback stream")

  private fun requireRouteId(value: String) {
    require(value.matches(Regex("[A-Za-z0-9_-]{1,128}"))) { "Invalid AUN route id" }
  }

  private fun stop(routeId: String) {
    val active = synchronized(lifecycle) { servers.remove(routeId) }
    active?.close()
  }

  private fun stopAll() {
    val active = synchronized(lifecycle) { servers.values.toList().also { servers.clear() } }
    active.forEach { it.close() }
  }

  private fun completion(promise: Promise) = object : LoopbackServer.Completion {
    override fun complete() { promise.resolve(null) }
    override fun fail(message: String) {
      promise.reject("ERR_AUN_LOOPBACK_WRITE", message, null)
    }
  }

  private fun report(routeId: String, type: String, id: Int, data: String? = null, error: String? = null) {
    val event = mutableMapOf<String, Any>("routeId" to routeId, "type" to type, "streamId" to id.toString())
    if (data != null) event["data"] = data
    if (error != null) event["error"] = error
    runCatching { sendEvent("onSocket", event) }
  }
}
