package dev.conclavehub

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

internal suspend fun Api.boot(base: String): Boot {
    val state = serverState(base)
    val needsAdmin = state.getBoolean("needsAdmin")
    val setupDone = state.getBoolean("setupDone")
    if (needsAdmin || !loggedIn || base != baseUrl) return Boot(needsAdmin, setupDone, null)
    return try {
        val me = JSONObject(get("api/me"))
        val profile = JSONObject(get("api/conclavehub/profile")).optJSONObject("profile")
        Boot(false, setupDone, Account(me.getString("username"), me.optString("role") == "admin",
            profile?.optString("displayName"), profileAvatar(profile)))
    } catch (_: Unauthorized) {
        Boot(false, setupDone, null)
    }
}

private enum class AuthStep { Welcome, Address, Login }

@Composable
internal fun AuthScreen(
    api: Api,
    url: String,
    setUrl: (String) -> Unit,
    admin: Boolean,
    initialError: String?,
    startAtWelcome: Boolean = false,
    onBoot: (Boot) -> Unit,
) {
    var user by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf(initialError) }
    var step by remember(startAtWelcome) {
        mutableStateOf(if (admin) AuthStep.Login else if (!startAtWelcome && url.isNotEmpty()) AuthStep.Login else AuthStep.Welcome)
    }
    var pro by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val title = if (admin) "Create the admin account" else "Sign in"

    fun attempt(message: (Exception) -> String, action: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                action()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Exception) {
                error = message(err)
            } finally {
                busy = false
            }
        }
    }

    fun connect(urls: List<String>, proId: Boolean) = attempt({ connectError(it, proId) }) {
        val (base, state) = api.findServer(urls)
        setUrl(base)
        if (state.getBoolean("needsAdmin")) onBoot(Boot(true, state.getBoolean("setupDone"), null))
        else step = AuthStep.Login
    }

    fun pair(link: PairLink) = attempt({ if (it is ApiFailure && it.code != null) it.message.orEmpty() else connectError(it) }) {
        api.claimPairing(link)
        setUrl(link.base)
        onBoot(api.boot(link.base))
    }

    val loginScanner = rememberLauncherForActivityResult(ScanContract()) { result ->
        val text = result.contents ?: return@rememberLauncherForActivityResult
        val link = parsePairLink(text)
        if (link != null) {
            pair(link)
        } else {
            val serverUrl = parseScannedServerUrl(text)
            if (serverUrl != null) connect(listOf(serverUrl), false)
            else error = "That is not a ConclaveHub code."
        }
    }

    fun go(next: AuthStep) {
        error = null
        step = next
    }

    fun submit() {
        if (busy) return
        if (admin && password != confirm) {
            error = "The two passwords are not the same."
            return
        }
        attempt({
            if (it is java.io.IOException) connectError(it)
            else it.message ?: if (admin) "Could not create the admin." else "Wrong username or password."
        }) {
            val base = api.serverUrl(url)
            val state = api.serverState(base)
            setUrl(base)
            val needsAdmin = state.getBoolean("needsAdmin")
            if (needsAdmin != admin) {
                onBoot(Boot(needsAdmin, state.getBoolean("setupDone"), null))
                return@attempt
            }
            val username = if (admin) api.createAdmin(base, code.trim(), user.trim(), password) else user.trim()
            api.login(base, username, password)
            val next = api.boot(base)
            password = ""
            confirm = ""
            onBoot(next)
        }
    }

    // Back from first-run setup lets the person choose a different server.
    BackHandler(admin && !busy) { onBoot(Boot(false, false, null)) }
    BackHandler(!admin && step != AuthStep.Welcome && !busy) { go(AuthStep.Welcome) }
    AuthCard {
        if (step != AuthStep.Login) {
            error?.let { ErrorBanner(it) }
            if (step == AuthStep.Welcome) WelcomeStep(api, busy, { error = it }, ::pair, { connect(listOf(it), false) }) {
                pro = it
                go(AuthStep.Address)
            } else AddressStep(pro, busy, { error = null }, { go(AuthStep.Welcome) }, ::connect)
            return@AuthCard
        }
        Text(title, style = MaterialTheme.typography.headlineSmall)
        if (admin) Text(
            "First run. The setup code is printed in the terminal where the ConclaveHub server started.",
            style = MaterialTheme.typography.bodyLarge, color = Web.muted,
        )
        error?.let { ErrorBanner(it) }
        if (!admin) Row(verticalAlignment = Alignment.CenterVertically) {
            Text(url.substringAfter("://"), Modifier.weight(1f), color = Web.muted)
            QuietButton({ go(AuthStep.Welcome) }, Modifier.heightIn(min = 44.dp), enabled = !busy) { Text("Change") }
        }
        if (admin) AuthField("Setup code", code, { code = it }, enabled = !busy)
        AuthField("Username", user, { user = it }, hint = if (admin) "Lowercase letters, digits, - or _." else "The first account is usually admin.", enabled = !busy)
        val ready = if (admin) code.isNotBlank() && user.isNotBlank() && password.length >= 10 && confirm.isNotEmpty()
            else url.isNotBlank() && user.isNotBlank()
        AuthField("Password", password, { password = it }, KeyboardType.Password,
            hint = if (admin) "At least 10 characters." else "Leave blank if your local server has no password.", enabled = !busy,
            onSubmit = if (!admin && ready) ::submit else null)
        if (admin) AuthField("Password again", confirm, { confirm = it }, KeyboardType.Password,
            enabled = !busy, onSubmit = if (ready) ::submit else null)
        PrimaryButton(::submit, Modifier.fillMaxWidth().heightIn(min = 48.dp), enabled = ready && !busy) {
            Text(if (busy) if (admin) "Creating…" else "Signing in…" else if (admin) "Create admin" else title)
        }
        if (!admin) OutlineButton({
            loginScanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setBeepEnabled(false).setOrientationLocked(false)
                .setPrompt("Point the camera at the code on your computer"))
        }, Modifier.fillMaxWidth().heightIn(min = 44.dp), enabled = !busy) {
            Text("Scan QR code instead")
        }
    }
}

/** The card in the middle of the pages before the app itself. */
@Composable
private fun AuthCard(content: @Composable ColumnScope.() -> Unit) {
    Box(Modifier.fillMaxSize().background(Web.surface2).imePadding().padding(24.dp), contentAlignment = Alignment.Center) {
        Surface(
            Modifier.widthIn(max = 460.dp).fillMaxWidth(),
            color = Web.surface, shape = Web.panel, shadowElevation = 4.dp,
            border = androidx.compose.foundation.BorderStroke(1.dp, Web.border),
        ) {
            Column(
                Modifier.verticalScroll(rememberScrollState()).padding(32.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Brand()
                content()
            }
        }
    }
}

/** Signed in, but the server does not answer. The caller keeps trying, so this goes away by itself. */
@Composable
internal fun OfflineScreen(url: String, reason: String, retry: () -> Unit, other: () -> Unit) = AuthCard {
    Text("Can't reach your ConclaveHub", style = MaterialTheme.typography.headlineSmall)
    Text(url.substringAfter("://"), color = Web.muted)
    ErrorBanner(reason)
    Text("You are still signed in. Trying again every few seconds…", color = Web.muted)
    PrimaryButton(retry, Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Try now") }
    QuietButton(other, Modifier.fillMaxWidth().heightIn(min = 44.dp)) { Text("Use another server") }
}

@Composable
private fun AuthField(
    label: String,
    value: String,
    change: (String) -> Unit,
    type: KeyboardType = KeyboardType.Text,
    hint: String? = null,
    enabled: Boolean,
    onSubmit: (() -> Unit)? = null,
) {
    Column(verticalArrangement = Arrangement.spacedBy(Web.fieldGap)) {
        WebField(value, change, Modifier.fillMaxWidth(), label = label, enabled = enabled, singleLine = true,
            visualTransformation = if (type == KeyboardType.Password) PasswordVisualTransformation() else VisualTransformation.None,
            keyboardOptions = KeyboardOptions(keyboardType = type, imeAction = if (onSubmit == null) ImeAction.Next else ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { onSubmit?.invoke() }))
        hint?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Web.muted) }
    }
}

@Composable
internal fun ErrorBanner(message: String) {
    Text(
        message, color = Web.errorInk,
        modifier = Modifier.fillMaxWidth().background(Web.errorFill, Web.control)
            .border(1.dp, Web.errorStroke, Web.control).padding(horizontal = 12.dp, vertical = 10.dp),
    )
}
