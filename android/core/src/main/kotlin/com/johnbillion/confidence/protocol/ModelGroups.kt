package com.johnbillion.confidence.protocol

data class ModelGroup(val label: String, val models: List<AgentModel>)

private val tierLabels = listOf(
    ModelTier.MostCapable to "Most capable",
    ModelTier.Balanced to "Balanced",
    ModelTier.Fast to "Fast and cheap",
    null to "Other",
)

/** The model list grouped by tier, in the server's order within each group, leaving out empty groups. */
fun modelGroups(models: List<AgentModel>): List<ModelGroup> =
    tierLabels.map { (tier, label) -> ModelGroup(label, models.filter { it.tier == tier }) }.filter { it.models.isNotEmpty() }
