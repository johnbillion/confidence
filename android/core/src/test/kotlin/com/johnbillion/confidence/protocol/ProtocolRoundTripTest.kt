package com.johnbillion.confidence.protocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Every example in schema/examples decodes into the generated Kotlin types and re-encodes unchanged. */
class ProtocolRoundTripTest {
    private val examplesDir = File(System.getProperty("confidence.repoRoot"), "schema/examples")

    private fun examples(): Map<String, List<JsonElement>> {
        val all = mutableMapOf<String, MutableList<JsonElement>>()
        examplesDir.listFiles { f -> f.name.endsWith(".json") }!!.sorted().forEach { file ->
            Json.parseToJsonElement(file.readText()).jsonObject.forEach { (type, list) ->
                all.getOrPut(type) { mutableListOf() }.addAll(list.jsonArray)
            }
        }
        return all
    }

    @Test
    fun everyExampleRoundTrips() {
        val all = examples()
        assertTrue("examples found", all.size > 50)
        var count = 0
        for ((type, list) in all) {
            @Suppress("UNCHECKED_CAST")
            val serializer = serializersByTypeName[type] as KSerializer<Any>? ?: error("No Kotlin type for $type")
            for (example in list) {
                val decoded = ProtocolJson.decodeFromJsonElement(serializer, example)
                val encoded = ProtocolJson.encodeToJsonElement(serializer, decoded)
                assertEquals("$type round trip", example, encoded)
                count++
            }
        }
        assertTrue(count > 100)
    }

    @Test
    fun everyTypeHasAKotlinSerializer() {
        for (type in examples().keys) assertTrue(type, serializersByTypeName.containsKey(type))
    }

    @Test
    fun operationsCarryUndoAndConfirmation() {
        for (op in Operations.all.values) {
            if (op.kind == OperationKind.Reversible) assertTrue(op.name, op.undo != null && Operations.all.containsKey(op.undo))
            if (op.kind == OperationKind.Permanent) assertTrue(op.name, !op.confirm.isNullOrBlank())
        }
    }

    @Test
    fun unknownFieldsFromNewerServersAreIgnored() {
        val m = decodeServerMessage("""{"type":"pong","nonce":"1","later":true}""")
        assertEquals(PongMessage(nonce = "1"), m)
        val cmd = encodeClientMessage(CommandMessage(commandId = "c", op = "server.info", input = JsonObject(emptyMap())))
        assertEquals("""{"type":"command","commandId":"c","op":"server.info","input":{}}""", cmd)
    }
}
