package io.github.fei2411.dsbot.system

import com.facebook.react.modules.websocket.WebSocketModule

object DsBotRelaySockets {
  fun install() {
    WebSocketModule.setCustomClientBuilder { builder ->
      builder.addInterceptor { chain ->
        val request = chain.request()
        // Only native relay callers opt out of React Native's synthesized Origin.
        chain.proceed(if (request.header("Origin") == "") {
          request.newBuilder().removeHeader("Origin").build()
        } else request)
      }
    }
  }
}
