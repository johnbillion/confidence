package com.johnbillion.confidence.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject

/** JSON settings that match the wire format: no nulls, `type` discriminates unions. */
val ProtocolJson: Json = Json {
    classDiscriminator = "type"
    explicitNulls = false
    encodeDefaults = false
    ignoreUnknownKeys = true
}

fun encodeClientMessage(message: ClientMessage): String = ProtocolJson.encodeToString(ClientMessage.serializer(), message)

fun decodeServerMessage(text: String): ServerMessage = ProtocolJson.decodeFromString(ServerMessage.serializer(), text)

inline fun <reified T> JsonElement.decodeAs(): T = ProtocolJson.decodeFromJsonElement(this)

inline fun <reified T> T.toJsonElement(): JsonElement = ProtocolJson.encodeToJsonElement(this)

val emptyInput: JsonObject = JsonObject(emptyMap())

fun JsonElement.objectOrEmpty(): JsonObject = runCatching { jsonObject }.getOrDefault(emptyInput)
