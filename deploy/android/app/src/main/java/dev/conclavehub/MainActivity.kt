package dev.conclavehub

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Bundle
import android.os.SystemClock
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import org.json.JSONObject

class MainActivity : ComponentActivity() {
    private lateinit var appPrefs: SharedPreferences
    private var pausedAt = 0L
    private var focused by mutableStateOf(false)
    private var unlocked by mutableStateOf(true)
    private var lockError by mutableStateOf<String?>(null)
    private var chatDestination by mutableStateOf<ChatDestination?>(null)
    private var openActivityTab by mutableStateOf(false)
    private var shellKeys: ((KeyEvent) -> Boolean)? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        receiveChat(intent)
        val prefs = getSharedPreferences("conclavehub", Context.MODE_PRIVATE)
        appPrefs = prefs
        val api = Api(prefs)
        if (isAppLockEnabled(prefs) && canUseDeviceLock(this)) {
            unlocked = false
        }
        setContent {
            val themeMode = remember(api, api.appearanceRevision) { api.globalText("theme") ?: api.deviceText("theme") ?: "system" }
            ConclaveHubTheme(themeMode) {
                Surface(Modifier.fillMaxSize()) {
                    Box(Modifier.windowInsetsPadding(WindowInsets.safeDrawing)) {
                        if (!unlocked) {
                            AppLockScreen(lockError) {
                                promptDeviceUnlock(this@MainActivity, {
                                    lockError = null
                                    unlocked = true
                                }, { lockError = it })
                            }
                        } else {
                            App(
                                api,
                                focused,
                                chatDestination,
                                { chatDestination = null },
                                openActivityTab,
                                { openActivityTab = false },
                            ) { shellKeys = it }
                        }
                    }
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (unlocked && pausedAt > 0L && SystemClock.elapsedRealtime() - pausedAt >= 30_000L &&
            isAppLockEnabled(appPrefs) && canUseDeviceLock(this)
        ) {
            unlocked = false
        }
        pausedAt = 0L
        focused = true
    }

    override fun onPause() {
        pausedAt = SystemClock.elapsedRealtime()
        focused = false
        super.onPause()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receiveChat(intent)
    }

    private fun receiveChat(intent: Intent) {
        if (intent.action == OPEN_ACTIVITY) {
            openActivityTab = true
            intent.action = null
            return
        }
        if (intent.action != OPEN_CHAT) return
        val parts = intent.data?.pathSegments ?: return
        if (parts.size != 3) return
        chatDestination = ChatDestination(intent.getStringExtra("server").orEmpty(), intent.getStringExtra("user").orEmpty(),
            parts[0], parts[1], parts[2], intent.getStringExtra("thread"))
        intent.action = null
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean =
        if (event.action == KeyEvent.ACTION_DOWN && shellKeys?.invoke(event) == true) true
        else super.dispatchKeyEvent(event)
}

@Composable
private fun App(
    api: Api,
    focused: Boolean,
    destination: ChatDestination?,
    consumeDestination: () -> Unit,
    openActivityTab: Boolean,
    consumeOpenActivity: () -> Unit,
    installKeys: (((KeyEvent) -> Boolean)?) -> Unit,
) {
    var boot by remember { mutableStateOf<Boot?>(null) }
    var url by remember { mutableStateOf(api.baseUrl) }
    var error by remember { mutableStateOf<String?>(null) }
    var startAtWelcome by remember { mutableStateOf(false) }
    var offline by remember { mutableStateOf<String?>(null) }
    var retry by remember { mutableStateOf(0) }
    val context = androidx.compose.ui.platform.LocalContext.current
    val nav = remember {
        Nav(
            onSignedOut = {
                BackgroundSyncService.stop(context)
                context.getSystemService(android.app.NotificationManager::class.java)?.cancelAll()
                consumeDestination()
                api.forget()
                boot = Boot(false, boot?.setupDone == true, null)
            },
            onSwitchAccount = { acc ->
                context.getSystemService(android.app.NotificationManager::class.java)?.cancelAll()
                consumeDestination()
                api.switchAccount(acc)
                url = acc.url
                offline = null
                error = null
                startAtWelcome = false
                boot = null
                retry++
            },
        )
    }
    val activity = androidx.activity.compose.LocalActivity.current
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(retry) {
        if (url.isEmpty()) boot = Boot(false, false, null)
        while (boot == null) {
            try {
                boot = api.boot(url)
            } catch (err: CancellationException) {
                throw err
            } catch (err: Exception) {
                // The saved sign-in is still good: wait for the server instead of asking for the password.
                if (api.loggedIn) {
                    offline = connectError(err)
                    delay(5000)
                    lifecycle.awaitFront()
                } else {
                    error = connectError(err)
                    boot = Boot(false, false, null)
                }
            }
        }
    }

    fun profileChanged(profile: JSONObject, finishSetup: Boolean = false) {
        val current = boot ?: return
        val account = current.account ?: return
        boot = current.copy(setupDone = current.setupDone || finishSetup,
            account = account.copy(displayName = profile.getString("displayName"), avatar = profileAvatar(profile)))
    }

    val gate = routeGate(boot)
    LaunchedEffect(gate) {
        if (gate == Gate.Ready && api.loggedIn) {
            val p = context.getSharedPreferences("conclavehub", Context.MODE_PRIVATE)
            if (BackgroundSyncService.isEnabled(p)) BackgroundSyncService.start(context)
        }
    }
    LaunchedEffect(openActivityTab, gate) {
        if (openActivityTab && gate == Gate.Ready) {
            nav.push(Screen.Global(Destination.Activity))
            consumeOpenActivity()
        }
    }
    when (gate) {
        Gate.Loading -> offline?.let { reason ->
            OfflineScreen(url, reason, { retry++ }) {
                startAtWelcome = true
                offline = null
                boot = Boot(false, false, null)
            }
        } ?: Text("Loading ConclaveHub…", Modifier.padding(40.dp), color = Web.muted)
        Gate.Admin, Gate.SignIn -> key(gate) {
            AuthScreen(api, url, { url = it }, gate == Gate.Admin, error, startAtWelcome = startAtWelcome) {
                boot = it
                error = null
                startAtWelcome = false
            }
        }
        Gate.Setup, Gate.Profile, Gate.Ready -> {
            // Android 11 and older end the app on the last Back, and its notifications with it. Leave it running, like Home does.
            BackHandler { activity?.moveTaskToBack(true) }
            BackHandler(gate == Gate.Ready && nav.canGoBack, nav::pop)
            val account = requireNotNull(boot?.account)
            val density = LocalDensity.current
            val zoom = remember(api, api.appearanceRevision) { api.deviceText("textZoom")?.toFloatOrNull() ?: 1f }
            CompositionLocalProvider(LocalDensity provides Density(density.density, density.fontScale * zoom)) {
                Shell(api, account, nav, gate == Gate.Ready && nav.current != Screen.Setup, installKeys, focused, destination, consumeDestination) { live, workspaces, loadError, desktop, unread, refreshWorkspaces ->
                    when (gate) {
                        Gate.Setup -> SetupWizard(api, nav, account) { profileChanged(it, finishSetup = true) }
                        Gate.Profile -> Page("Your profile") {
                            Text("Before you start: how should agents and other people see you?", color = Web.muted)
                            ProfileForm(api, nav, account, "Save and continue") { profileChanged(it) }
                        }
                        else -> when (val screen = nav.current) {
                            Screen.Home -> HomeScreen(api, boot?.account?.displayName.orEmpty(), workspaces, loadError, unread, nav, live, account.admin)
                            is Screen.Global -> key(screen.destination) {
                                when (screen.destination) {
                                    Destination.Activity -> ActivityPage(api, nav, live, workspaces.orEmpty(), account.admin)
                                    Destination.Assistant -> AssistantPage(api, nav, live, workspaces.orEmpty())
                                    Destination.Traces -> TracesPage(api, nav)
                                    Destination.Tasks -> TaskBoard(api, nav, live, workspaces.orEmpty())
                                    Destination.Agents -> AgentsPage(api, nav, workspaces.orEmpty(), null, focused)
                                    Destination.Skills -> SkillsPage(api, nav, live)
                                    Destination.Learning -> LearningPage(api, nav)
                                    Destination.Usage -> UsagePage(api, nav, live)
                                    Destination.Computers -> ComputersPage(api, nav, workspaces.orEmpty(), boot?.account?.admin == true)
                                    Destination.Sessions -> SessionsScreen(api, nav)
                                    Destination.Settings -> SettingsScreen(api, nav, account, focused, screen.tab) { profileChanged(it) }
                                }
                            }
                            is Screen.AgentDetail -> AgentsPage(api, nav, workspaces.orEmpty(), screen.id, focused)
                            is Screen.Space, is Screen.WorkspaceSettings -> {
                                val space = if (screen is Screen.WorkspaceSettings) Screen.Space(screen.ws, screen.channel)
                                    else screen as Screen.Space
                                key(space.ws.id) {
                                    WorkspaceScreen(api, live, space, nav, desktop, account, refreshWorkspaces,
                                        settings = screen is Screen.WorkspaceSettings)
                                }
                            }
                            is Screen.Terminal -> key(screen.session.id) {
                                val state = workData(nav, api, screen.session.id, poll = 5000L) {
                                    api.sessions().find { it.id == screen.session.id } ?: screen.session
                                }
                                val session = state.value ?: screen.session
                                var restart by remember { mutableStateOf(0) }
                                key(restart) {
                                    TerminalScreen(api, session, nav::pop, nav::signedOut, controls = {
                                        SessionActions(api, nav, session, nav::pop) { restart++; state.reload() }
                                    })
                                }
                            }
                            Screen.Support -> SupportScreen(api, nav, focused)
                            Screen.Setup -> SetupWizard(api, nav, account) {
                                profileChanged(it, finishSetup = true)
                                nav.allWorkspaces()
                            }
                            Screen.NewWorkspace -> NewWorkspaceScreen(api, nav, { ws ->
                                refreshWorkspaces()
                                nav.replace(Screen.Space(ws))
                            })
                        }
                    }
                }
            }
        }
    }
}
