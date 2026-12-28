package dev.conclavehub

import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.json.JSONObject

internal data class DecisionGate(
    val id: String,
    val agentId: String,
    val question: String,
    val options: List<String>,
    val status: String,
    val createdAt: Long,
)

internal fun parseDecisionGates(raw: String): List<DecisionGate> {
    val trimmed = raw.trim()
    val rows = when {
        trimmed.startsWith("[") -> trimmed.rows()
        trimmed.startsWith("{") -> {
            val obj = JSONObject(trimmed)
            when {
                obj.optJSONArray("data") != null -> obj.rows("data")
                obj.optJSONArray("decisions") != null -> obj.rows("decisions")
                else -> emptyList()
            }
        }
        else -> emptyList()
    }
    return rows.mapNotNull { o ->
        val id = o.str("id") ?: return@mapNotNull null
        val q = o.str("question") ?: return@mapNotNull null
        val opts = o.optJSONArray("options").strings()
        DecisionGate(
            id = id,
            agentId = o.optString("agentId", o.optString("sessionId", "agent")),
            question = q,
            options = opts,
            status = o.optString("status", "pending"),
            createdAt = o.optLong("createdAt"),
        )
    }
}

@Composable
internal fun DecisionGateCard(api: Api, nav: Nav, gate: DecisionGate, onResolved: () -> Unit) {
    var answerText by remember(gate.id) { mutableStateOf("") }
    WorkBox {
        Strong("Decision needed · ${gate.agentId}")
        Meta(ago(gate.createdAt))
        PlainExcerpt(gate.question)
        WithWorkActions(nav) { state, run ->
            fun sendAnswer(value: String) {
                val trimmed = value.trim()
                if (trimmed.isEmpty()) return
                run {
                    api.post("api/decisions/${enc(gate.id)}/answer", json("answer" to trimmed))
                    state.status = "Decision answered."
                    onResolved()
                }
            }
            if (gate.options.isNotEmpty()) {
                Actions {
                    gate.options.forEachIndexed { idx, opt ->
                        WorkButton(opt, primary = idx == 0, enabled = !state.busy) { sendAnswer(opt) }
                    }
                }
            }
            WebField(
                value = answerText,
                onValueChange = { answerText = it },
                placeholder = { Text("Type custom answer…") },
                singleLine = true,
            )
            Actions {
                WorkButton("Send answer", primary = gate.options.isEmpty(), enabled = !state.busy && answerText.isNotBlank()) {
                    sendAnswer(answerText)
                }
                WorkButton("Dismiss", enabled = !state.busy) {
                    run {
                        api.post("api/decisions/${enc(gate.id)}/dismiss", JSONObject())
                        state.status = "Decision dismissed."
                        onResolved()
                    }
                }
            }
        }
    }
}

@Composable
internal fun DecisionGatesBanner(api: Api, nav: Nav, live: Live) {
    val gates = workData(nav, api, live.generation) { parseDecisionGates(api.get("api/decisions?status=pending")) }
    LaunchedEffect(live, gates) {
        live.events.collect { (event, _) ->
            if (event == "decision:pending" || event == "decision:answered") gates.reload()
        }
    }
    val pending = gates.value.orEmpty()
    if (pending.isEmpty()) return
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        pending.take(2).forEach { gate ->
            key(gate.id) { DecisionGateCard(api, nav, gate, gates::reload) }
        }
        if (pending.size > 2) {
            QuietButton({ nav.push(Screen.Global(Destination.Activity)) }) {
                Text("+${pending.size - 2} more waiting — View all in Activity")
            }
        }
    }
}
