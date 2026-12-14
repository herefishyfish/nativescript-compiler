package org.nativescript.kit

import java.net.URLDecoder

// Angular's router with @nativescript/angular's page-router-outlets and RouterExtensions, over the
// Frame and Page compiled from core (kit-apple's Router.swift).

/** The route a component was created for (Angular `ActivatedRoute`): set by the router before it constructs the routed component. */
class ActivatedRoute(
    params: Map<String, String>,
    val outlet: String = Router.PRIMARY,
    internal val url: List<String> = emptyList(),
    queryParams: Map<String, String> = emptyMap(),
    fragment: String? = null,
    data: Map<String, Any?> = emptyMap(),
) {
    internal var queryParamMapData: Map<String, String> = queryParams
    internal var fragmentValue: String? = fragment
    val snapshot = ActivatedRouteSnapshot(
        params = JSRecord(params.toList()),
        queryParams = JSRecord(queryParams.toList()),
        data = JSRecord(data.toList()),
        url = JSArray(url.map { UrlSegment(it) }.toMutableList()),
        fragment = fragment,
        outlet = outlet,
    )

    /** `route.params`: the route's parameters, replayed to each subscriber. */
    val params = RxBehaviorSubject(snapshot.params)
    val queryParams = RxBehaviorSubject(snapshot.queryParams)
    val data = RxBehaviorSubject(snapshot.data)
    val paramMap = RxBehaviorSubject(ParamMap(snapshot.params))
    val queryParamMap = RxBehaviorSubject(ParamMap(snapshot.queryParams))
    val fragment = RxBehaviorSubject<String?>(fragment)
    val title = RxBehaviorSubject<String?>(null)

    internal fun updateQuery(nextQuery: Map<String, String>, nextFragment: String?) {
        queryParamMapData = nextQuery
        fragmentValue = nextFragment
        val queryRecord = JSRecord(nextQuery.toList())
        snapshot.queryParams = queryRecord
        snapshot.fragment = nextFragment
        queryParams.next(queryRecord)
        queryParamMap.next(ParamMap(queryRecord))
        fragment.next(nextFragment)
        childRoute?.updateQuery(nextQuery, nextFragment)
    }
    var routeConfig: JSObject? = null
        set(value) {
            field = value
            snapshot.routeConfig = value
        }

    internal var parentRoute: ActivatedRoute? = null
        set(value) {
            field = value
            snapshot.parentSnapshot = value?.snapshot
        }
    internal var childRoute: ActivatedRoute? = null
        set(value) {
            field = value
            snapshot.childSnapshot = value?.snapshot
        }

    val root: ActivatedRoute
        get() {
            var r = this
            while (true) {
                r = r.parentRoute ?: break
            }
            return r
        }
    val parent: ActivatedRoute? get() = parentRoute
    val firstChild: ActivatedRoute? get() = childRoute
    val children: JSArray<ActivatedRoute> get() = childRoute?.let { JSArray(mutableListOf(it)) } ?: JSArray()
    val pathFromRoot: JSArray<ActivatedRoute>
        get() {
            val chain = ArrayList<ActivatedRoute>()
            var r: ActivatedRoute? = this
            while (r != null) { chain.add(r); r = r.parentRoute }
            chain.reverse()
            return JSArray(chain)
        }

    companion object {
        var current = ActivatedRoute(emptyMap())
    }
}

/** A route of a flat table (an app configured without a route tree). */
class Route(path: String, internal val make: () -> View) {
    internal val segments = path.split("/").filter { it.isNotEmpty() }
}

/**
 * A route of the app's configuration (Angular's `Route`), lazy children and components resolved at compile time; [data]
 * is the route's with what it inherits from its parents.
 */
class RouteConfig(val rawPath: String, internal val outlet: String = Router.PRIMARY, internal val redirectTo: String? = null, internal val full: Boolean = false, internal val guards: Int? = null, internal val data: List<Pair<String, Any?>> = emptyList(), internal val children: List<RouteConfig> = emptyList(), internal val make: (() -> View)? = null) {
    internal val segments = rawPath.split("/").filter { it.isNotEmpty() }
}

/** Angular's `RouterStateSnapshot`, as guards receive it: a URL and the route it shows. */
class RouterStateSnapshot(val url: String, val root: ActivatedRouteSnapshot = ActivatedRouteSnapshot()) {
    override fun toString(): String = url
}

/** A route guard compiled from the app, called with Angular's arguments for its kind (two, or four for canDeactivate). */
typealias RouteGuard = (Any?, Any?, Any?, Any?) -> Any?

private val routeKey = jsSymbol("NativeScriptKit:route")

/** `inject(Page)`: the routed page being built, else the page shown. */
fun injectedPage(): Page = pagesBuilding.lastOrNull() ?: (FrameBase.topmost()?.currentPage as? Page) ?: Page()

private var Page.route: ActivatedRoute?
    get() = jsGet(this, routeKey.key) as? ActivatedRoute
    set(value) = jsSet(this, routeKey.key, value)

/**
 * Each outlet is a frame; a URL within an outlet resolves through the configuration to a component, and
 * navigating to a URL the outlet does not show creates a Page, renders the component into it and navigates
 * the frame to it with the extras' `animated`, `clearHistory` and `transition`, as PageRouterOutlet does.
 * Going back is the frame's, and the router follows it as @nativescript/angular's popstate navigation does: after the
 * page is navigated from, a navigation to the URL of the page under it runs the guards, then destroys the component.
 */
class Router {
    /** The flat table of apps configured without a route tree. */
    var routes: List<Route> = emptyList()
    var initial = "/"
    var config: List<RouteConfig> = emptyList()
    /** `router.events`: a NavigationEnd after each navigation, back navigations included. */
    val events = RxSubject<NavigationEnd>()
    private var navigationId = 0.0
    private var lastExtras: Any? = null

    init {
        _NSVerifyTrace.registerRouteHandler { path ->
            navigateByUrl(path)
        }
    }

    fun getCurrentNavigation(): Any? {
        val extras = lastExtras ?: return null
        return JSObject("extras" to extras)
    }

    /** [match]: the routes the page's URL resolved through; [component]: the routed component, kept for canDeactivate guards; [step]: the component RouteConfig activated at this outlet level. */
    private class Entry(val owner: Owner, val route: ActivatedRoute, val match: Match?, val step: RouteConfig? = null) {
        var component: Any? = null
    }

    /** A URL resolved through the configuration: the routes, root first, the segments each consumed, the parameters and the URL once redirects applied. */
    private class Match(val chain: List<RouteConfig>, val consumed: List<List<String>>, val params: Map<String, String>, val url: List<String>, val absoluteRedirect: Boolean = false)

    /** How an outlet's navigation ended, or where its guards redirect it. */
    private sealed class Outcome {
        class Done(val shown: Shown) : Outcome()
        class Redirect(val tree: UrlTree) : Outcome()
    }

    /** How an outlet's navigation ended. */
    private enum class Shown { UNMATCHED, ALREADY, NAVIGATED, CANCELLED }

    private val guardTable = HashMap<Int, HashMap<String, MutableList<RouteGuard>>>()
    /** The latest navigation: one whose guards settle after a newer one started is cancelled. */
    private var navigations = 0
    /** The components of the pages being built, innermost last. */
    private val rendering = ArrayList<Any?>()

    /** [injector]: the injector of the view holding the outlet, which its routed components inject from. */
    private class Outlet(frame: Frame, val routes: List<RouteConfig>, val injector: Injector?, val parent: Outlet? = null, hostView: AngularView? = EffectOrder.current.view) {
        private val frameRef = java.lang.ref.WeakReference(frame)
        val frame: Frame? get() = frameRef.get()
        private val hostViewRef = hostView?.let { java.lang.ref.WeakReference(it) }
        /** The AngularView holding this `<page-router-outlet>`, so routed child views propagate `markDirty()` upward. */
        val hostView: AngularView? get() = hostViewRef?.get()
        /** The pages navigated to in this outlet and not navigated back from, the shown one last. */
        val entries = ArrayList<Entry>()
        /** A nested primary `<page-router-outlet>` rendered inside this outlet's current component. */
        var child: Outlet? = null
    }

    /** Remaining nested primary component steps waiting for a shell component to mount its inner `<page-router-outlet>`. */
    private class PendingChild(
        val parentOutlet: Outlet,
        val parentRoute: ActivatedRoute,
        val steps: List<RouteConfig>,
        val stepIndex: Int,
        val params: Map<String, String>,
        val queryParams: Map<String, String>,
        val fragment: String?,
        val url: List<String>,
        val extras: Any?,
        val match: Match,
    )

    private val buildingOutlets = ArrayList<Outlet>()
    private var pendingChild: PendingChild? = null

    private val outlets = HashMap<String, Outlet>()
    /** Navigations to outlets not created yet, applied when they are. */
    private val pending = HashMap<String, List<String>>()
    /** The outlets in the order they were last navigated, for `back()`. */
    private val history = ArrayList<String>()
    /** A flat route table's outlet: the injector and enclosing view of the view holding it. */
    private var flatInjector: Injector? = null
    private var flatHostViewRef: java.lang.ref.WeakReference<AngularView>? = null

    /** The app ended (core's exit event): every routed component is destroyed, newest first, and the outlets forgotten. */
    fun destroy() {
        for (outlet in outlets.values) for (entry in outlet.entries.asReversed()) entry.owner.dispose()
        outlets.clear()
        pending.clear()
        history.clear()
    }

    /** A route guard of the route registered under [route] (`RouteConfig.guards`). */
    fun addGuard(route: Double, kind: String, guard: RouteGuard) {
        guardTable.getOrPut(route.toInt()) { HashMap() }.getOrPut(kind) { ArrayList() }.add(guard)
    }

    /** A routed component whose route has canDeactivate guards, kept as the page's component. */
    fun <C> activating(component: C): C {
        if (rendering.isNotEmpty()) rendering[rendering.size - 1] = component
        return component
    }

    /** A `page-router-outlet`: a frame showing its outlet's URL. A route that fails to render is reported and the frame stays empty. */
    fun outlet(name: String = PRIMARY): View {
        val frame = Frame()
        if (config.isEmpty()) {
            flatInjector = Injector.current
            flatHostViewRef = EffectOrder.current.view?.let { java.lang.ref.WeakReference(it) }
            resolveFlatRoute(initial)?.let { (route, params) -> jsReport { push(route.make, ActivatedRoute(params), frame, null, injector = flatInjector) } }
            return frame
        }
        // A nested unnamed `<page-router-outlet>` inside an active routed component binds as its parent outlet's child
        // rather than overwriting the root primary outlet.
        if (name == PRIMARY && buildingOutlets.isNotEmpty()) {
            val parent = buildingOutlets.last()
            val child = Outlet(frame, emptyList(), Injector.current, parent = parent)
            parent.child = child
            Owner.current?.onCleanup { if (parent.child === child) parent.child = null }
            val next = pendingChild
            if (next != null && next.parentOutlet === parent) {
                pendingChild = null
                val nextStep = next.steps[next.stepIndex]
                val nextRoute = ActivatedRoute(next.params, PRIMARY, urlUpTo(next.match, nextStep), queryParams = next.queryParams, fragment = next.fragment, data = nextStep.data.toMap()).also {
                    it.routeConfig = JSObject("path" to nextStep.rawPath)
                }
                nextRoute.parentRoute = next.parentRoute
                next.parentRoute.childRoute = nextRoute
                if (next.stepIndex + 1 < next.steps.size) {
                    pendingChild = PendingChild(child, nextRoute, next.steps, next.stepIndex + 1, next.params, next.queryParams, next.fragment, next.url, next.extras, next.match)
                }
                val innerExtras = JSObject("animated" to false, "clearHistory" to true)
                nextStep.make?.let { make ->
                    jsReport { push(make, nextRoute, frame, innerExtras, child, child.injector, next.match, nextStep) }
                }
            }
            return frame
        }
        outlets[name] = Outlet(frame, if (name == PRIMARY) config else routesIn(config, name), Injector.current)
        val url = if (name == PRIMARY) emptyList() else pending.remove(name)
        if (url != null) {
            show(name, url, null, begin(), { outcome ->
                if (outcome is Outcome.Redirect) navigateByUrl(outcome.tree)
                else if (name == PRIMARY && (outcome as Outcome.Done).shown == Shown.NAVIGATED) ended("/")
            }, ::jsReportUncaught)
        }
        return frame
    }

    fun navigate(commands: JSArray<*>, extras: Any? = null): JSPromise<Boolean> = navigate(commands.storage.toList(), extras)

    /** A navigation whose component throws shows nothing new, and its promise rejects with the error, as Angular's router's does. */
    fun navigate(commands: List<Any?>, extras: Any? = null): JSPromise<Boolean> {
        val (promise, resolvers) = JSPromise.pending<Boolean>()
        try {
            navigation(commands, extras, { resolvers.resolve(it) }, { resolvers.reject(it) })
        } catch (e: Throwable) {
            resolvers.reject(jsCaught(e))
        }
        return promise
    }

    /** A navigation's token: navigations a component starts while its page is built belong to the one building it. */
    private fun begin(): Int {
        if (pagesBuilding.isEmpty()) navigations += 1
        return navigations
    }

    private fun navigation(commands: List<Any?>, extras: Any?, done: (Boolean) -> Unit, fail: (Any?) -> Unit) {
        if (!jsIsNullish(extras)) lastExtras = extras
        val relativeTo = routeOf(field(extras, "relativeTo"))
        val urlQuery = LinkedHashMap<String, String>()
        var urlFragment: String? = null
        val targets = ArrayList<Pair<String, List<String>>>()
        val segments = ArrayList<String>()
        var absolute = false
        for ((i, command) in commands.withIndex()) {
            val outletsOf = if (command is String) null else field(command, "outlets")
            when {
                command is String -> {
                    if (i == 0 && command.startsWith("/")) absolute = true
                    val (pathPart, qPart, fPart) = splitUrlQueryAndFragment(command)
                    urlQuery.putAll(qPart)
                    if (fPart != null) urlFragment = fPart
                    segments += pathPart.split("/").filter { it.isNotEmpty() }
                }
                outletsOf != null -> for (key in (outletsOf as? JSDynamic)?.jsKeys ?: emptyList()) {
                    val items = (jsBox(field(outletsOf, key)) as? JSArray<*>)?.storage ?: emptyList<Any?>()
                    targets.add(key to items.flatMap { jsToString(it).split("/").filter { s -> s.isNotEmpty() } })
                }
                else -> segments.add(jsToString(command))
            }
        }
        val currentRoute = relativeTo ?: deepestEntry(outlets[PRIMARY])?.route
        val (queryParams, fragment) = resolveQueryAndFragment(urlQuery, urlFragment, extras, currentRoute)
        if (config.isEmpty()) {
            val path = segments.joinToString("/")
            val (route, params) = resolveFlatRoute(path) ?: return done(false)
            val frame = FrameBase.topmost() as? Frame ?: return done(false)
            push(route.make, ActivatedRoute(params, queryParams = queryParams, fragment = fragment), frame, extras, injector = flatInjector)
            ended("/" + segments.joinToString("/"))
            return done(true)
        }
        if (segments.isNotEmpty()) {
            if (absolute || relativeTo == null) {
                targets.add(0, PRIMARY to segments)
            } else {
                val url = relativeTo.url.toMutableList()
                for (s in segments) {
                    if (s == "..") { if (url.isNotEmpty()) url.removeAt(url.size - 1) } else if (s != ".") url.add(s)
                }
                targets.add(0, relativeTo.outlet to url)
            }
        }
        val token = begin()
        var ok = true
        var navigated = false
        var index = 0
        // Outlet by outlet: one whose guards return a promise continues when it settles.
        fun next() {
            if (index == targets.size) {
                if (navigated) ended(if (absolute || relativeTo == null) "/" + segments.joinToString("/") else this.url)
                return done(ok)
            }
            val (name, url) = targets[index++]
            // The primary URL `/home` with outlets names the route holding them, already shown.
            if (name == PRIMARY && index == 1 && targets.size > 1 && current(PRIMARY)?.firstOrNull() == url.firstOrNull()) return next()
            if (outlets[name]?.frame == null) {
                pending[name] = url
                return next()
            }
            show(name, url, extras, token, { outcome ->
                when {
                    // The first navigation's promise takes the redirect's result, as Angular's does.
                    outcome is Outcome.Redirect -> {
                        val str = outcome.tree.toString()
                        try { navigation(listOf(if (str.startsWith("/")) str else "/$str"), extras, done, fail) } catch (e: Throwable) { fail(jsCaught(e)) }
                    }
                    (outcome as Outcome.Done).shown == Shown.CANCELLED -> done(false)
                    else -> {
                        ok = outcome.shown != Shown.UNMATCHED && ok
                        navigated = navigated || outcome.shown == Shown.NAVIGATED
                        next()
                    }
                }
            }, fail, queryParams = queryParams, fragment = fragment)
        }
        next()
    }

    fun navigateByUrl(urlTarget: Any?, extras: Any? = null): JSPromise<Boolean> {
        val str = (jsBox(urlTarget) as? UrlTree)?.toString() ?: jsToString(urlTarget)
        return navigate(listOf(if (str.startsWith("/")) str else "/$str"), extras)
    }

    /** `back()`: the outlet of the given route, else the deepest nested outlet or one navigated last that can go back, else the topmost frame. */
    fun back(options: Any? = null) {
        jsReport {
            val route = routeOf(field(options, "relativeTo"))
            val own = route?.let { outlets[it.outlet] }
            if (own != null && goBackDeepest(own)) return@jsReport
            for (name in history.reversed()) {
                val o = outlets[name] ?: continue
                if (goBackDeepest(o)) return@jsReport
            }
            FrameBase.goBack()
        }
    }

    private fun goBackDeepest(outlet: Outlet): Boolean {
        val child = outlet.child
        if (child != null && goBackDeepest(child)) return true
        val frame = outlet.frame
        if (frame != null && frame.canGoBack()) {
            frame.goBack()
            return true
        }
        return false
    }

    private fun canGoBackDeepest(outlet: Outlet): Boolean {
        val child = outlet.child
        if (child != null && canGoBackDeepest(child)) return true
        return outlet.frame?.canGoBack() == true
    }

    fun backToPreviousPage() = back()

    /** `RouterExtensions.router`: the router itself. */
    val router: Router get() = this

    /** `router.url`: the primary outlet's URL. */
    val url: String get() = "/" + (current(PRIMARY) ?: emptyList()).joinToString("/")

    val routerState: JSObject
        get() = JSObject(
            "snapshot" to JSObject("url" to url, "root" to ActivatedRoute.current.snapshot),
            "root" to ActivatedRoute.current,
        )

    fun createUrlTree(commands: Any?, extras: Any? = null): UrlTree {
        val items = (jsBox(commands) as? JSArray<*>)?.storage ?: emptyList<Any?>()
        val joined = items.joinToString("/") { jsToString(it) }.trim('/')
        val q = field(extras, "queryParams")
        val f = field(extras, "fragment") as? String
        return UrlTree("/$joined", q, f)
    }

    fun serializeUrl(tree: Any?): String = (jsBox(tree) as? UrlTree)?.toString() ?: jsToString(tree)

    fun parseUrl(raw: String): UrlTree = DefaultUrlSerializer().parse(raw)

    fun isActive(targetUrl: Any?, exact: Any? = false): Boolean {
        val target = (jsBox(targetUrl) as? UrlTree)?.toString() ?: jsToString(targetUrl)
        val isExact = (jsBox(exact) as? Boolean) ?: (field(exact, "paths") == "exact")
        return if (isExact) url == target else url.startsWith(target)
    }

    fun canGoBack(@Suppress("UNUSED_PARAMETER") options: Any? = null): Boolean = history.any { outlets[it]?.let(::canGoBackDeepest) == true }

    fun canGoBackToPreviousPage(): Boolean = canGoBack()

    private fun routesIn(routes: List<RouteConfig>, outlet: String): List<RouteConfig> =
        routes.filter { it.outlet == outlet } + routes.flatMap { routesIn(it.children, outlet) }

    private fun urlUpTo(match: Match, step: RouteConfig): List<String> {
        val idx = match.chain.indexOfFirst { it === step }
        if (idx < 0 || idx == match.chain.size - 1) return match.url
        val prefix = ArrayList<String>()
        for (i in 0..idx) prefix.addAll(match.consumed[i])
        return prefix
    }

    private fun deepestEntry(outlet: Outlet?): Entry? {
        var o = outlet
        while (o?.child?.entries?.isNotEmpty() == true) o = o.child
        return o?.entries?.lastOrNull()
    }

    private fun current(name: String): List<String>? = deepestEntry(outlets[name])?.route?.url

    private fun ended(url: String) {
        navigationId += 1
        events.next(NavigationEnd(navigationId, url, this.url))
        if (_NSVerifyTrace.enabled) {
            _NSVerifyTrace.emit("navigation", "navigate", this.url, "{\"url\":${_NSVerifyTrace.jsonString(this.url)}}")
        }
    }

    /**
     * An outlet's navigation to a URL, as Angular's router runs it: canMatch while the URL is matched (a route whose guards
     * return false is passed over), canDeactivate of the routes the outlet leaves, then canActivateChild and canActivate of
     * each route it activates, root first. Guards that all return synchronously keep the navigation synchronous.
     * [leaving]: the page the frame went back from, whose URL stays the outlet's until the guards pass; the navigation
     * then shows the page under it instead of a new one.
     */
    private fun show(name: String, url: List<String>, extras: Any?, token: Int, done: (Outcome) -> Unit, fail: (Any?) -> Unit, leaving: Entry? = null, queryParams: Map<String, String> = emptyMap(), fragment: String? = null) {
        val outlet = outlets[name] ?: return done(Outcome.Done(Shown.UNMATCHED))
        val candidates = matches(outlet.routes, url, if (name == PRIMARY) PRIMARY else null).filter { it.chain.lastOrNull()?.make != null }
        val current = leaving ?: deepestEntry(outlet)
        val currentUrl = "/" + (current?.route?.url ?: emptyList()).joinToString("/")
        val matched = java.util.IdentityHashMap<RouteConfig, Boolean>()

        fun activate(found: Match) {
            if (token != navigations) return done(Outcome.Done(Shown.CANCELLED))
            if (leaving == null && current != null && current.route.url == found.url) {
                if (current.route.queryParamMapData == queryParams && current.route.fragmentValue == fragment) {
                    return done(Outcome.Done(Shown.ALREADY))
                }
                current.route.root.updateQuery(queryParams, fragment)
                return done(Outcome.Done(Shown.NAVIGATED))
            }
            val route = ActivatedRoute(found.params, name, found.url, queryParams = queryParams, fragment = fragment, data = found.chain.last().data.toMap()).also {
                it.routeConfig = JSObject("path" to found.chain.last().rawPath)
            }
            val nextUrl = "/" + found.url.joinToString("/")
            // Routes the outlet shows already, with the same segments, are reused: their guards don't run again.
            var reused = 0
            val old = current?.match
            if (old != null) {
                while (reused < minOf(old.chain.size, found.chain.size) && old.chain[reused] === found.chain[reused] && old.consumed[reused] == found.consumed[reused]) reused++
            }
            val groups = ArrayList<List<() -> Any?>>()
            if (current != null && old != null) {
                val currentState = RouterStateSnapshot(currentUrl, current.route.snapshot)
                val nextState = RouterStateSnapshot(nextUrl, route.snapshot)
                for (i in old.chain.indices.reversed()) {
                    if (i < reused) break
                    val component = if (i == old.chain.size - 1) current.component else null
                    val calls = guards(old.chain[i], "canDeactivate").map { g -> { g(component, current.route.snapshot, currentState, nextState) } }
                    if (calls.isNotEmpty()) groups.add(calls)
                }
            }
            val state = RouterStateSnapshot(nextUrl, route.snapshot)
            for (i in reused until found.chain.size) {
                val children = found.chain.subList(0, i).asReversed().flatMap { guards(it, "canActivateChild") }.map { g -> { g(route.snapshot, state, null, null) } }
                if (children.isNotEmpty()) groups.add(children)
                val calls = guards(found.chain[i], "canActivate").map { g -> { g(route.snapshot, state, null, null) } }
                if (calls.isNotEmpty()) groups.add(calls)
            }
            check(groups, outlet, { verdict ->
                if (token != navigations || verdict == false) return@check done(Outcome.Done(Shown.CANCELLED))
                if (verdict is UrlTree) return@check done(Outcome.Redirect(verdict))
                if (leaving != null) {
                    outlet.entries.remove(leaving)
                    leaving.owner.dispose()
                    return@check done(Outcome.Done(Shown.NAVIGATED))
                }
                val steps = found.chain.filter { it.make != null }
                if (steps.isEmpty()) return@check done(Outcome.Done(Shown.UNMATCHED))
                var curOutlet: Outlet = outlet
                var stepIdx = 0
                var parentRoute: ActivatedRoute? = null
                while (stepIdx < steps.size - 1) {
                    val existing = curOutlet.entries.lastOrNull()
                    val childOutlet = curOutlet.child
                    if (existing != null && existing.step === steps[stepIdx] && childOutlet?.frame != null) {
                        parentRoute = existing.route
                        curOutlet = childOutlet
                        stepIdx++
                    } else {
                        break
                    }
                }
                val frame = curOutlet.frame
                val step = steps[stepIdx]
                val make = step.make
                if (frame == null || make == null) return@check done(Outcome.Done(Shown.UNMATCHED))
                val stepIdxInChain = found.chain.indexOfFirst { it === step }
                val effectiveParent = parentRoute ?: if (stepIdxInChain > 0) {
                    ActivatedRoute(found.params, name, urlUpTo(found, found.chain[stepIdxInChain - 1]), queryParams = queryParams, fragment = fragment, data = found.chain[stepIdxInChain - 1].data.toMap()).also {
                        it.routeConfig = JSObject("path" to found.chain[stepIdxInChain - 1].rawPath)
                    }
                } else null
                val stepRoute = if (stepIdx == steps.size - 1 && effectiveParent == null) route else ActivatedRoute(found.params, name, urlUpTo(found, step), queryParams = queryParams, fragment = fragment, data = step.data.toMap()).also {
                    it.routeConfig = JSObject("path" to step.rawPath)
                    if (effectiveParent != null) {
                        it.parentRoute = effectiveParent
                        effectiveParent.childRoute = it
                    }
                }
                history.remove(name)
                history.add(name)
                if (stepIdx + 1 < steps.size) {
                    pendingChild = PendingChild(curOutlet, stepRoute, steps, stepIdx + 1, found.params, queryParams, fragment, found.url, extras, found)
                }
                try {
                    push(make, stepRoute, frame, extras, curOutlet, curOutlet.injector, found, step)
                } catch (e: Throwable) {
                    pendingChild = null
                    return@check fail(jsCaught(e))
                }
                done(Outcome.Done(Shown.NAVIGATED))
            }, fail)
        }

        var index = 0
        fun candidate() {
            if (token != navigations) return done(Outcome.Done(Shown.CANCELLED))
            if (index >= candidates.size) return done(Outcome.Done(Shown.UNMATCHED))
            val found = candidates[index++]
            if (found.chain.any { matched[it] == false }) return candidate()
            val segments = JSArray(url.map { UrlSegment(it) }.toMutableList())
            val unchecked = found.chain.filter { matched[it] == null && guards(it, "canMatch").isNotEmpty() }
            var at = 0
            fun canMatch() {
                if (at == unchecked.size) return activate(found)
                val route = unchecked[at++]
                val calls = guards(route, "canMatch").map { g -> { g(JSObject("path" to route.segments.joinToString("/")), segments, null, null) } }
                check(listOf(calls), outlet, { verdict ->
                    when (verdict) {
                        null -> { matched[route] = true; canMatch() }
                        is UrlTree -> done(Outcome.Redirect(verdict))
                        else -> { matched[route] = false; candidate() }
                    }
                }, fail)
            }
            canMatch()
        }
        candidate()
    }

    private fun guards(route: RouteConfig, kind: String): List<RouteGuard> = route.guards?.let { guardTable[it]?.get(kind) } ?: emptyList()

    /**
     * Guards group by group, in the outlet's injection context. Each group's guards are all called first, then the first
     * result that isn't true decides (Angular's prioritizedGuardValue): false cancels, a UrlTree redirects, and anything
     * else passes. A promise, or an Observable's first value, defers what follows until it settles. [next] takes null
     * (passed), false or the UrlTree.
     */
    private fun check(groups: List<List<() -> Any?>>, outlet: Outlet, next: (Any?) -> Unit, fail: (Any?) -> Unit) {
        var at = 0
        fun group() {
            if (at == groups.size) return next(null)
            val calls = groups[at++]
            val results = try {
                Injector.runInContext(outlet.injector) { calls.map { it() } }
            } catch (e: Throwable) {
                return fail(jsCaught(e))
            }
            fun result(i: Int) {
                if (i == results.size) return group()
                val decide = { value: Any? ->
                    val v = jsBox(value)
                    if (v is UrlTree || v == false) next(v) else result(i + 1)
                }
                when (val r = jsBox(results[i])) {
                    is JSThenable -> r.jsSubscribe(decide, fail)
                    is RxObservable<*> -> first(r, decide)
                    else -> decide(r)
                }
            }
            result(0)
        }
        group()
    }

    /** An Observable's first value (Angular's `first()`): the kit's Observables complete with no value only by never emitting. */
    @Suppress("UNCHECKED_CAST")
    private fun first(source: RxObservable<*>, next: (Any?) -> Unit) {
        var taken = false
        var subscription: TeardownHandle? = null
        subscription = (source as RxObservable<Any?>).subscribe { value ->
            if (!taken) {
                taken = true
                subscription?.unsubscribe()
                next(value)
            }
        }
        if (taken) subscription.unsubscribe()
    }

    /**
     * PageRouterOutlet's `activateOnGoForward`: a new page, the component rendered into it in a scope of its own, and the frame navigated to it.
     * A component that throws leaves the outlet as it was.
     */
    private fun push(make: () -> View, route: ActivatedRoute, frame: Frame, extras: Any?, outlet: Outlet? = null, injector: Injector?, match: Match? = null, step: RouteConfig? = null) {
        val page = Page()
        page.route = route
        val owner = Owner(null)
        // Shown before the component renders, as Angular's URL is current by activation: a navigation the
        // component makes while rendering (a tab view filling its outlets) finds this route already there.
        val entry = Entry(owner, route, match, step)
        outlet?.entries?.add(entry)
        val previousRoute = ActivatedRoute.current
        ActivatedRoute.current = route
        pagesBuilding.add(page)
        if (outlet != null) buildingOutlets.add(outlet)
        rendering.add(null)
        val pending = Reactivity.pending()
        val view = try {
            owner.run { EffectOrder.detached(outlet?.hostView ?: flatHostViewRef?.get()) { Injector.runInContext(injector, make) } }
        } catch (e: Throwable) {
            owner.dispose()
            outlet?.entries?.remove(entry)
            ActivatedRoute.current = previousRoute
            throw e
        } finally {
            pagesBuilding.removeAt(pagesBuilding.size - 1)
            if (outlet != null) buildingOutlets.removeAt(buildingOutlets.size - 1)
            entry.component = rendering.removeAt(rendering.size - 1)
        }
        if (view !== page) page.content = view
        if (Reactivity.schedule == Reactivity.Schedule.TASK) Reactivity.detectChanges(after = pending)
        entry.component?.let { comp ->
            val fire = {
                frame.notify(JSObject("eventName" to "activate", "object" to frame, "component" to comp))
            }
            if (frame.hasListeners("activate")) fire() else jsSetTimeout(fire)
        }
        val outletRef = outlet?.let { java.lang.ref.WeakReference(it) }
        page.on(PageBase.navigatedFromEvent, { data ->
            if (jsTruthy(jsGet(data, "isBackNavigation"))) {
                val o = outletRef?.get()
                if (o == null) owner.dispose() else jsSetTimeout({ returned(o, entry) })
            }
        })
        val clearHistory = jsTruthy(field(extras, "clearHistory"))
        if (clearHistory && outletRef != null) {
            page.once(PageBase.navigatedToEvent, { _ ->
                val o = outletRef.get() ?: return@once
                val cleared = o.entries.filter { it !== entry }
                o.entries.retainAll { it === entry }
                for (old in cleared) old.owner.dispose()
            })
        }
        val animated = field(extras, "animated")
        val navigation = mutableListOf<Pair<String, Any?>>(
            "create" to jsFunction { page },
            "clearHistory" to clearHistory,
            "animated" to (if (animated == null) true else jsTruthy(animated)),
        )
        field(extras, "transition")?.let { navigation.add("transition" to it) }
        frame.navigate(JSObject(navigation))
    }

    /**
     * The router following its outlet's frame back from [entry]'s page (Angular's popstate navigation, which its location
     * listener starts in a timer): to the page under it, guarded as any navigation. Until the guards pass the outlet keeps
     * the page's URL and component, as Angular's router keeps its state when a navigation is cancelled.
     */
    private fun returned(outlet: Outlet, entry: Entry) {
        val at = outlet.entries.indexOf(entry)
        val name = outlets.entries.firstOrNull { it.value === outlet }?.key
        if (at < 1 || name == null) {
            entry.owner.dispose()
            if (at >= 0) {
                outlet.entries.removeAt(at)
                outlet.parent?.entries?.lastOrNull()?.route?.childRoute = outlet.entries.lastOrNull()?.route
                ended(url)
            }
            return
        }
        val prev = outlet.entries[at - 1]
        show(name, prev.route.url, null, begin(), { outcome ->
            when {
                outcome is Outcome.Redirect -> navigateByUrl(outcome.tree)
                (outcome as Outcome.Done).shown == Shown.NAVIGATED -> ended(url)
            }
        }, ::jsReportUncaught, entry, queryParams = prev.route.queryParamMapData, fragment = prev.route.fragmentValue)
    }

    /** Every way a URL resolves through the routes, in the order Angular's router tries them. A redirect that applies ends the search, as in Angular. */
    private fun matches(routes: List<RouteConfig>, url: List<String>, outlet: String?): List<Match> {
        val found = ArrayList<Match>()
        for (route in routes) {
            if (outlet != null && route.outlet != outlet) continue
            val redirect = route.redirectTo
            if (redirect != null) {
                val applies = if (route.full) url == route.segments else url.take(route.segments.size) == route.segments
                if (!applies) continue
                val target = redirect.split("/").filter { it.isNotEmpty() } + url.drop(route.segments.size)
                return found + if (redirect.startsWith("/")) matches(config, target, PRIMARY).map { Match(it.chain, it.consumed, it.params, it.url, absoluteRedirect = true) } else matches(routes, target, outlet)
            }
            if (url.size < route.segments.size) continue
            val params = HashMap<String, String>()
            var matched = true
            for ((pattern, part) in route.segments.zip(url)) {
                if (pattern.startsWith(":")) params[pattern.substring(1)] = URLDecoder.decode(part, "UTF-8")
                else if (pattern != part) { matched = false; break }
            }
            if (!matched) continue
            val own = url.take(route.segments.size)
            val rest = url.drop(route.segments.size)
            val children = route.children.filter { it.outlet == PRIMARY }
            val childMatches = if (children.isNotEmpty()) matches(children, rest, PRIMARY) else emptyList()
            if (childMatches.isNotEmpty()) {
                for (inner in childMatches) {
                    if (inner.absoluteRedirect) found.add(inner)
                    else found.add(Match(listOf(route) + inner.chain, listOf(own) + inner.consumed, params + inner.params, own + inner.url))
                }
            } else if (route.make != null && rest.isEmpty()) {
                found.add(Match(listOf(route), listOf(own), params, if (route.segments.isEmpty()) emptyList() else url))
            }
        }
        return found
    }

    private fun resolveFlatRoute(path: String): Pair<Route, Map<String, String>>? {
        val parts = path.split("/").filter { it.isNotEmpty() }
        for (route in routes) {
            if (route.segments.size != parts.size) continue
            val params = HashMap<String, String>()
            var matched = true
            for ((pattern, part) in route.segments.zip(parts)) {
                if (pattern.startsWith(":")) params[pattern.substring(1)] = URLDecoder.decode(part, "UTF-8")
                else if (pattern != part) { matched = false; break }
            }
            if (matched) return route to params
        }
        return null
    }

    companion object {
        const val PRIMARY = "primary"
        // An Angular app's entry sets the routes before its root view is made, so this registers the app's teardown first.
        val shared = Router().also { router ->
            NativeScriptApplication.beforeExit.add { router.destroy() }
            NativeScriptApplication.afterExit.add { AppInjector.destroy() }
        }
    }
}

typealias KitRouter = Router
typealias KitActivatedRoute = ActivatedRoute

/** `relativeTo`: the kit's route, or the compiled Angular `ActivatedRoute` that wraps it as `_kit`. */
private fun routeOf(value: Any?): ActivatedRoute? = value as? ActivatedRoute ?: field(value, "_kit") as? ActivatedRoute

/** A key of an options object script passes, null when absent. */
private fun field(target: Any?, key: String): Any? = if (jsIsNullish(target)) null else jsBox(jsGet(target, key)).let { if (it === JSNull) null else it }

private fun splitUrlQueryAndFragment(raw: String): Triple<String, Map<String, String>, String?> {
    var path = raw
    var fragment: String? = null
    val hashIdx = path.indexOf('#')
    if (hashIdx >= 0) {
        fragment = path.substring(hashIdx + 1)
        path = path.substring(0, hashIdx)
    }
    val query = LinkedHashMap<String, String>()
    val qIdx = path.indexOf('?')
    if (qIdx >= 0) {
        val qStr = path.substring(qIdx + 1)
        path = path.substring(0, qIdx)
        for (part in qStr.split("&")) {
            if (part.isEmpty()) continue
            val eq = part.indexOf('=')
            if (eq >= 0) {
                query[jsDecodeURIComponent(part.substring(0, eq))] = jsDecodeURIComponent(part.substring(eq + 1))
            } else {
                query[jsDecodeURIComponent(part)] = ""
            }
        }
    }
    return Triple(path, query, fragment)
}

private fun resolveQueryAndFragment(urlQuery: Map<String, String>, urlFragment: String?, extras: Any?, current: ActivatedRoute?): Pair<Map<String, String>, String?> {
    val handling = (field(extras, "queryParamsHandling") as? String) ?: ""
    val result = LinkedHashMap<String, String>()
    if (handling == "merge" || handling == "preserve") {
        current?.queryParamMapData?.let { result.putAll(it) }
    }
    if (handling != "preserve") {
        result.putAll(urlQuery)
        val raw = field(extras, "queryParams")
        val flat = jsBox(raw)
        if (flat != null && flat !== JSNull) {
            for (k in jsKeysOf(flat)) {
                val v = jsGetOptional(flat, k)
                if (jsIsNullish(v)) result.remove(k)
                else result[k] = jsToString(v)
            }
        }
    }
    val preserveFragment = jsTruthy(field(extras, "preserveFragment"))
    val extrasFragment = field(extras, "fragment") as? String
    val fragment = if (preserveFragment) current?.fragmentValue else (extrasFragment ?: urlFragment)
    return result to fragment
}

/** `registerElement(tag, () => Class, meta?)`: compiled templates name each view's class; a meta registers its child hooks. */
fun registerElement(tag: String, type: Any?, meta: Any? = null) {
    if (meta != null) kitRegisterViewMeta(tag, type, meta)
}

/** Runtime registry and mount helper for Angular's `[ngComponentOutlet]` / `*ngComponentOutlet`. */
object ComponentOutlet {
    private val factories = HashMap<Class<*>, (Region, Any?) -> Unit>()

    fun register(type: Class<*>, render: (Region, Any?) -> Unit) {
        factories[type] = render
    }

    fun mount(region: Region, component: () -> Any?, injector: (() -> Any?)? = null, inputs: (() -> Any?)? = null) {
        var currentType: Class<*>? = null
        var branchOwner: Owner? = null
        Owner.current?.onCleanup { branchOwner?.dispose() }
        Effect {
            val raw = try { component() } catch (e: Throwable) { jsReportUncaught(jsCaught(e)); null }
            val cls = jsBox(raw) as? Class<*>
            if (cls == currentType) return@Effect
            currentType = cls
            val inj = try { injector?.invoke()?.let { jsBox(it) as? Injector } } catch (_: Throwable) { null }
            val inp = try { inputs?.invoke() } catch (_: Throwable) { null }
            untrack {
                branchOwner?.dispose()
                branchOwner = null
                val factory = cls?.let { factories[it] }
                if (factory == null) {
                    region.set(emptyList())
                    return@untrack
                }
                val owner = Owner(null)
                branchOwner = owner
                jsReport {
                    if (inj != null) Injector.runInContext(inj) { owner.run { factory(region, inp) } }
                    else owner.run { factory(region, inp) }
                }
            }
        }
    }
}

/** Runtime helper for dynamic/recursive `[ngTemplateOutlet]` / `*ngTemplateOutlet` and `TemplateRef` closures. */
object TemplateOutlet {
    fun bind(ref: TemplateRef, render: (Region, Any?) -> Unit) {
        ref._render = { anyRegion, ctx ->
            val region = anyRegion as? Region
            if (region != null) render(region, ctx)
        }
        ref._detached = { ctx, injector ->
            val owner = Owner(null)
            val region = Region(null)
            val run = { owner.run { render(region, ctx) } }
            jsReport {
                val inj = jsBox(injector) as? Injector
                if (inj != null) Injector.runInContext(inj, run)
                else run()
            }
            EmbeddedViewRef(ctx) { owner.dispose() }
        }
    }

    fun make(render: (Region, Any?) -> Unit): TemplateRef = TemplateRef().also { bind(it, render) }

    fun mount(region: Region, template: () -> Any?, context: (() -> Any?)? = null) {
        var branchOwner: Owner? = null
        Owner.current?.onCleanup { branchOwner?.dispose() }
        Effect {
            val tpl = jsBox(try { template() } catch (_: Throwable) { null }) as? TemplateRef
            val ctx = try { context?.invoke() } catch (_: Throwable) { null }
            untrack {
                branchOwner?.dispose()
                branchOwner = null
                val render = tpl?._render
                if (render == null) {
                    region.set(emptyList())
                    return@untrack
                }
                val owner = Owner(null)
                branchOwner = owner
                jsReport { owner.run { render(region, ctx) } }
            }
        }
    }
}

/** Scopes `TemplateRef.current()` and `ViewContainerRef.current()` for custom structural directives (`*myDir`). */
object StructuralDirective {
    fun <T> scope(region: Region, template: TemplateRef, body: () -> T): T {
        val vcr = ViewContainerRef()
        vcr._clear = { region.set(emptyList()) }
        vcr._mount = { tpl, ctx ->
            val owner = Owner(null)
            jsReport { owner.run { tpl._render?.invoke(region, ctx) } }
            EmbeddedViewRef(ctx) {
                owner.dispose()
                region.set(emptyList())
            }
        }
        return TemplateRef.with(template) {
            ViewContainerRef.with(vcr, body)
        }
    }
}
