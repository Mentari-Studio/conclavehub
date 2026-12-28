package dev.conclavehub

import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

private const val QR_ICON = "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h-3zM20 14h1M14 20h1M18 18h3v3h-3z"
private const val COMPUTER_ICON = "M3 4h18v12H3zM8 20h8M12 16v4"

/** Android 17 asks before an app may talk to devices on the Wi-Fi; older versions have no such question. */
private const val LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"

/** Runs an action once the local network question is answered. A "no" still runs it: the address may be on the internet. */
@Composable
private fun rememberLocalNetwork(): Pair<Boolean, (() -> Unit) -> Unit> {
    val context = LocalContext.current
    var next by remember { mutableStateOf<(() -> Unit)?>(null) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { next?.invoke(); next = null }
    val allowed = Build.VERSION.SDK_INT < 37 || context.checkSelfPermission(LOCAL_NETWORK) == PackageManager.PERMISSION_GRANTED
    return allowed to { action -> if (allowed) action() else { next = action; ask.launch(LOCAL_NETWORK) } }
}

/** The first page: scan a code, pick a computer found on the Wi-Fi, or type where it is. */
@Composable
internal fun WelcomeStep(api: Api, busy: Boolean, fail: (String) -> Unit, pair: (PairLink) -> Unit, connect: (String) -> Unit, type: (Boolean) -> Unit) {
    val (allowed, withNetwork) = rememberLocalNetwork()
    val context = LocalContext.current
    val uri = LocalUriHandler.current
    val found = remember { mutableStateListOf<String>() }
    var looking by remember { mutableStateOf(false) }
    var search by remember { mutableIntStateOf(if (allowed) 1 else 0) }
    val scanner = rememberLauncherForActivityResult(ScanContract()) { result ->
        val text = result.contents ?: return@rememberLauncherForActivityResult
        val link = parsePairLink(text)
        if (link != null) {
            withNetwork { pair(link) }
        } else {
            val serverUrl = parseScannedServerUrl(text)
            if (serverUrl != null) withNetwork { connect(serverUrl) }
            else fail("That is not a ConclaveHub code. On your computer, open ConclaveHub and choose Connect phone or tablet.")
        }
    }
    LaunchedEffect(search) {
        if (search == 0) return@LaunchedEffect
        found.clear()
        looking = true
        try {
            api.discover(context) { if (it !in found) found += it }
        } finally {
            looking = false
        }
    }

    Text("Connect to your ConclaveHub", style = MaterialTheme.typography.headlineSmall)
    Text("ConclaveHub runs on a computer. This app opens it from here.", style = MaterialTheme.typography.bodyLarge, color = Web.muted)
    PrimaryButton({
        scanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setBeepEnabled(false).setOrientationLocked(false)
            .setPrompt("Point the camera at the code on your computer"))
    }, Modifier.fillMaxWidth().heightIn(min = 52.dp), enabled = !busy) {
        WebIcon(QR_ICON, Web.accentInk)
        Spacer(Modifier.width(10.dp))
        Text(if (busy) "Connecting…" else "Scan QR code")
    }
    Text(
        "On your computer, open ConclaveHub, click your picture at the top right, then Connect phone or tablet.",
        style = MaterialTheme.typography.bodyMedium, color = Web.muted,
    )

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("On this Wi-Fi", Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
            if (looking) Text("Searching…", color = Web.muted)
            else QuietButton({ withNetwork { search++ } }, Modifier.heightIn(min = 44.dp), enabled = !busy) {
                Text(if (search == 0) "Search" else "Search again")
            }
        }
        found.forEach { url ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp).background(Web.accentSoft, Web.panel).border(Web.stroke, Web.border, Web.panel)
                    .clickable(enabled = !busy, role = Role.Button) { connect(url) }.padding(horizontal = 14.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                WebIcon(COMPUTER_ICON, Web.accent)
                Text("ConclaveHub at ${url.substringAfter("://")}", Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
                Text("Connect", color = Web.accent, style = MaterialTheme.typography.labelLarge)
            }
        }
        if (!looking && search > 0 && found.isEmpty())
            Text("Nothing found. The computer must be on, and ConclaveHub must be open to your Wi-Fi.", color = Web.muted)
    }

    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlineButton({ type(false) }, Modifier.weight(1f).heightIn(min = 48.dp), enabled = !busy) { Text("Type the address", textAlign = TextAlign.Center) }
        OutlineButton({ type(true) }, Modifier.weight(1f).heightIn(min = 48.dp), enabled = !busy) { Text("Use a Pro ID", textAlign = TextAlign.Center) }
    }
    QuietButton({ runCatching { uri.openUri("https://conclavehub.com") } }, Modifier.fillMaxWidth().heightIn(min = 44.dp)) {
        Text("I don't have ConclaveHub yet")
    }
}

/** Where the server is: address and port for the free edition, only the ID for Pro. */
@Composable
internal fun AddressStep(startPro: Boolean, busy: Boolean, clearError: () -> Unit, back: () -> Unit, connect: (List<String>, Boolean) -> Unit) {
    val (_, withNetwork) = rememberLocalNetwork()
    var pro by remember { mutableStateOf(startPro) }
    var scheme by remember { mutableStateOf("http") }
    var menu by remember { mutableStateOf(false) }
    var host by remember { mutableStateOf("") }
    var port by remember { mutableStateOf(DEFAULT_PORT) }
    var id by remember { mutableStateOf("") }
    // An error is about the old address, so it goes once that changes.
    LaunchedEffect(pro, scheme, host, port, id) { clearError() }
    val urls = if (pro) proServerUrls(id) else if (host.isBlank()) emptyList() else ownServerUrls(scheme, host, port)
    val submit = { if (urls.isNotEmpty() && !busy) { if (pro) connect(urls, true) else withNetwork { connect(urls, false) } } }
    val done = KeyboardActions(onDone = { submit() })

    Text("Where is your ConclaveHub?", style = MaterialTheme.typography.headlineSmall)
    Row(Modifier.fillMaxWidth().background(Web.surface3, Web.panel).padding(4.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        listOf(false to "Local / Custom URL", true to "Pro ID").forEach { (value, label) ->
            Box(
                Modifier.weight(1f).heightIn(min = 44.dp).background(if (pro == value) Web.surface else Web.surface3, Web.row)
                    .selectable(pro == value, enabled = !busy, role = Role.Tab) { pro = value },
                contentAlignment = Alignment.Center,
            ) { Text(label, color = if (pro == value) Web.accent else Web.text2, fontWeight = FontWeight.SemiBold) }
        }
    }
    if (pro) {
        WebField(id, { id = it }, Modifier.fillMaxWidth(), label = "Pro ID", enabled = !busy, singleLine = true,
            placeholder = { Text("my-server-1a2b") },
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done), keyboardActions = done)
        Text("Find it at conclavehub.com, in your account, under Address name. Using Pro on your own LAN or custom domain? Switch to Local / Custom URL.",
            style = MaterialTheme.typography.bodySmall, color = Web.muted)
    } else {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Bottom) {
            Box {
                SelectBox("Type", scheme, { menu = true }, enabled = !busy)
                WebMenu(menu, { menu = false }) {
                    listOf("http" to "http (home network)", "https" to "https (secure address)").forEach { (value, label) ->
                        WebMenuItem({ Text(label) }, {
                            // A secure address usually has no port; a home one has the default port.
                            if (value != scheme) port = if (value == "https") "" else DEFAULT_PORT
                            scheme = value
                            menu = false
                        })
                    }
                }
            }
            WebField(port, { port = it.filter(Char::isDigit).take(5) }, Modifier.weight(1f), label = "Port", enabled = !busy, singleLine = true,
                height = Web.selectHeight, placeholder = { Text("Automatic") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Next))
        }
        WebField(host, { host = it }, Modifier.fillMaxWidth(), label = "IP address or name", enabled = !busy, singleLine = true,
            height = Web.selectHeight, placeholder = { Text("192.168.1.5") },
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done), keyboardActions = done)
        Text("Usually only the IP address is needed. It is shown on your computer in Settings, Remote access.",
            style = MaterialTheme.typography.bodySmall, color = Web.muted)
    }
    PrimaryButton(submit, Modifier.fillMaxWidth().heightIn(min = 48.dp), enabled = urls.isNotEmpty() && !busy) {
        Text(if (busy) "Connecting…" else "Continue")
    }
    QuietButton(back, Modifier.fillMaxWidth().heightIn(min = 44.dp), enabled = !busy) { Text("Back") }
}
