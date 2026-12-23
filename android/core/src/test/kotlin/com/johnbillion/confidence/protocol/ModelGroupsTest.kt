package com.johnbillion.confidence.protocol

import org.junit.Assert.assertEquals
import org.junit.Test

class ModelGroupsTest {
    @Test
    fun groupsByTierInAFixedOrderKeepingTheServersOrderAndLeavingOutEmptyGroups() {
        val groups = modelGroups(
            listOf(
                AgentModel("new", "New"),
                AgentModel("small", "Small", tier = ModelTier.Fast),
                AgentModel("large", "Large", tier = ModelTier.MostCapable, tags = listOf("Security")),
                AgentModel("tiny", "Tiny", tier = ModelTier.Fast),
            ),
        )
        assertEquals(
            listOf(
                "Most capable" to listOf("large"),
                "Fast and cheap" to listOf("small", "tiny"),
                "Other" to listOf("new"),
            ),
            groups.map { g -> g.label to g.models.map { it.id } },
        )
        assertEquals(emptyList<ModelGroup>(), modelGroups(emptyList()))
    }
}
