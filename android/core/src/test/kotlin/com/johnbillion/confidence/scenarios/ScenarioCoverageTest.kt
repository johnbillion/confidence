package com.johnbillion.confidence.scenarios

import com.johnbillion.confidence.protocol.OperationKind
import com.johnbillion.confidence.protocol.Operations
import org.junit.Assert.assertEquals
import org.junit.Test

class ScenarioCoverageTest {
    private val ids = ScenarioTest.scenarios().map { it[0] as String }.toSet()

    @Test
    fun everyReversibleOperationHasUndoScenariosOnlineAndOffline() {
        val missing = Operations.all.values.filter { it.kind == OperationKind.Reversible }.flatMap { op ->
            listOf("online", "offline").map { "undo.${op.name}.$it" }
        }.filterNot { it in ids }
        assertEquals("Missing scenarios", emptyList<String>(), missing)
    }

    @Test
    fun everyCreateOperationHasScenariosOnlineAndOffline() {
        val missing = Operations.all.values.filter { it.kind == OperationKind.Create }.flatMap { op ->
            listOf("online", "offline").map { "create.${op.name}.$it" }
        }.filterNot { it in ids }
        assertEquals("Missing scenarios", emptyList<String>(), missing)
    }

    @Test
    fun everyPermanentOperationHasCancelScenariosOnlineAndOffline() {
        val missing = Operations.all.values.filter { it.kind == OperationKind.Permanent }.flatMap { op ->
            listOf("online", "offline").map { "permanent.${op.name}.cancel.$it" }
        }.filterNot { it in ids }
        assertEquals("Missing scenarios", emptyList<String>(), missing)
    }
}
