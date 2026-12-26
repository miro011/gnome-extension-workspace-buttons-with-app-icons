// The purpose of this function is to make the processing of stuff more efficient (same loop processes mulitple elements, keeping track of window ids themselves insteaad of mapping them every time etc.)

import Meta from "gi://Meta";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import WorkspaceButtons from "./workspace-buttons.js";
import Topbars from "./topbars.js";
import * as globals from "./globals.js";

export default class Renderer {
    constructor(extensionInst) {
        this.extensionInst = extensionInst;
        this._init();
    }

    _init() {
        //log("renderer => _init");

        this.delayFuncPromises = new Map();
        this.gnomeEventIdsObj = {
            "global": {"component": global, "props": {"display": [], "workspace_manager": [], "window_manager": []}},
            "main": {"component": Main, "props": {"layoutManager": []}}
        };

        this.numMonitors = global.display.get_n_monitors();
        if (this.numMonitors === 0) {
            // wait till a monitor is added to fully initialize
            this._enable_gnome_monitor_events();
            return;
        }
        this.wssOnlyOnPrimary = this.extensionInst.mutterSettings.get("workspaces-only-on-primary");
        this.mainMonitorIndex = Main.layoutManager.primaryMonitor.index;

        this.winContRepr = []; // [m0[ws0[winObj, winObj], ws1[winObj]], m1[...]....] - same structure as the ws buttons container
        this.winIdsMeta = {};
        
        this.topbars = new Topbars(this);
        this.workspaceButtons = new WorkspaceButtons(this);

        this._initial_population();
        this._enable_gnome_monitor_events();
        this._enable_settings_events();
        this._enable_gnome_events();

        globals.update_stylesheet_and_reload_style(this.extensionInst);
    }

    destroy({ full = true, restorePrimaryMonitor = true } = {}) {
        //log(`renderer => destroy(${full}, ${restorePrimaryMonitor})`);

        // clear all promises from the delay function
        for (let [timerId, resolve] of this.delayFuncPromises) {
            clearTimeout(timerId);
            resolve();
        }
        this.delayFuncPromises.clear();

        // clear all GNOME events
        for (let componentName in this.gnomeEventIdsObj) {
            let componentObj = this.gnomeEventIdsObj[componentName]["component"];
            for (let propName in this.gnomeEventIdsObj[componentName]["props"]) {
                let propObj = componentObj[propName];
                for (let eventId of this.gnomeEventIdsObj[componentName]["props"][propName]) {
                    propObj.disconnect(eventId);
                }
            }
        }
        this.gnomeEventIdsObj = null;


        if (this.numMonitors > 0) {
            this.extensionInst.mutterSettings.reset_events();

            this.topbars.destroy();
            this.topbars = null;

            this.workspaceButtons.destroy();
            this.workspaceButtons = null;

            // for the workspaces that remain, we wanna clean up the window added event
            for (let wsIndex=0; wsIndex<global.workspace_manager.get_n_workspaces(); wsIndex++) {
                let wsObj = global.workspace_manager.get_workspace_by_index(wsIndex);
                if (wsObj.hasOwnProperty("_windowAddedEventId")) {
                    wsObj.disconnect(wsObj._windowAddedEventId);
                    delete wsObj["_windowAddedEventId"]; // Completely remove property
                }
            }

            this.winContRepr = null;
            this.winIdsMeta = null;
            this.wssOnlyOnPrimary = null;
            if (restorePrimaryMonitor) {
                Main.layoutManager.primaryMonitor = Main.layoutManager.monitors[this.mainMonitorIndex];
            }
            this.mainMonitorIndex = null;
        }

        this.numMonitors = null;

        if (full===true) {
            this.extensionInst.extSettings.reset_events();
            this.delayFuncPromises = null;
            this.extensionInst = null;
        }
    }

    //////////////////////////////////////

    _initial_population() {
        //log("initial population");

        for (let monitorIndex=0; monitorIndex<this.numMonitors; monitorIndex++) {
            this.winContRepr.push([]);

            this.topbars.add_topbar(monitorIndex);
            let newWsBtnsContainer = this.workspaceButtons.add_container();
            this.topbars.append_workspace_buttons(monitorIndex, newWsBtnsContainer)

            for (let wsIndex = 0; wsIndex < global.workspace_manager.get_n_workspaces(); wsIndex++) {
                if (this.wssOnlyOnPrimary && monitorIndex !== this.mainMonitorIndex && wsIndex > 0) {
                    continue;
                }
                
                this.winContRepr[monitorIndex].push([]);

                this.workspaceButtons.add_ws_btn(monitorIndex, wsIndex);

                let workspaceObj = global.workspace_manager.get_workspace_by_index(wsIndex);
                let windowsObjs = global.display.get_tab_list(Meta.TabList.NORMAL, workspaceObj).filter(win => win.get_monitor() === monitorIndex);
                for (let windowObj of windowsObjs) {
                    this.winContRepr[monitorIndex][wsIndex].push(windowObj);
                    this.winIdsMeta[windowObj.get_id()] = {"monitorIndex":monitorIndex, "wsIndex":wsIndex};
                    this.workspaceButtons.add_window_icon("r", windowObj, monitorIndex, wsIndex); // windows list is already in the right order
                }

                this._add_window_added_event_to_workspace(wsIndex);
            }
        }

        this.workspaceButtons.update_active_workspace();

        //this._debug_log_structures();
    }

    _enable_settings_events() {
        let id;

        id = this.extensionInst.mutterSettings.realTimeObj.connect('changed::workspaces-only-on-primary', async () => {
            this.destroy({ full: false, restorePrimaryMonitor: true });
            await this.delay(1000);
            this._init();
        });
        this.extensionInst.mutterSettings.add_event_id(id);

        id = this.extensionInst.mutterSettings.realTimeObj.connect('changed::dynamic-workspaces', async () => {
            this.destroy({ full: false, restorePrimaryMonitor: true });
            await this.delay(1000);
            this._init();
        });
        this.extensionInst.mutterSettings.add_event_id(id);
    }

    // Seperate so that if there are no monitors, we only enable this one. Once a monitor is connected the extension will reload everything properly
    _enable_gnome_monitor_events() {
        this.gnomeEventIdsObj["main"]["props"]["layoutManager"].push(Main.layoutManager.connect('monitors-changed', async () => {
            //log("monitors-changed");
            this.destroy({ full: false, restorePrimaryMonitor: false }); // When monitors are changed the primary monitor (if changed) is reassigned on its own
            await this.delay(1000);
            this._init();
        }));
    }


    _enable_gnome_events() {
        this.gnomeEventIdsObj["global"]["props"]["workspace_manager"].push(global.workspace_manager.connect("active-workspace-changed", () => {
            //log("active-workspace-changed");
            if (this.wssOnlyOnPrimary) {
                // fixes a bug where when workspaces is only on primary and workspace is switched while the non-primary monitor is focused, the workspace switched to has the window from the pvevious workspace (on the main monitor)
                Main.layoutManager.primaryMonitor = Main.layoutManager.monitors[this.mainMonitorIndex];
            }
            this.workspaceButtons.update_active_workspace();
        }));

        this.gnomeEventIdsObj["global"]["props"]["workspace_manager"].push(global.workspace_manager.connect("workspace-added", (wm, wsIndex) => {
            //log("ws added");
            // if workspaces is only on primary, it can only be added to the main monitor, otherwise, all monitors
            if (this.wssOnlyOnPrimary) {
                this.winContRepr[this.mainMonitorIndex].splice(wsIndex, 0, []);
                this.workspaceButtons.add_ws_btn(this.mainMonitorIndex, wsIndex);
            }
            else {
                for (let monitorIndex=0; monitorIndex<this.numMonitors; monitorIndex++) {
                    this.winContRepr[monitorIndex].splice(wsIndex, 0, []);
                    this.workspaceButtons.add_ws_btn(monitorIndex, wsIndex);
                }
            }
            this._add_window_added_event_to_workspace(wsIndex);
        }));

        this.gnomeEventIdsObj["global"]["props"]["workspace_manager"].push(global.workspace_manager.connect("workspace-removed", (wm, wsIndex) => {
            //log("ws removed");
            if (this.wssOnlyOnPrimary) {
                this.winContRepr[this.mainMonitorIndex].splice(wsIndex, 1);
                this.workspaceButtons.rm_ws_btn(this.mainMonitorIndex, wsIndex);
            }
            else {
                for (let monitorIndex=0; monitorIndex<this.numMonitors; monitorIndex++) {
                    this.winContRepr[monitorIndex].splice(wsIndex, 1);
                    this.workspaceButtons.rm_ws_btn(monitorIndex, wsIndex);
                }
            }
            this.workspaceButtons.update_active_workspace();
        }));
        
        this.gnomeEventIdsObj["global"]["props"]["workspace_manager"].push(global.workspace_manager.connect("workspaces-reordered", () => {
            //log("workspaces-reordered");
            this.destroy({ full: false, restorePrimaryMonitor: false });
            this._init();
        }));


        this.gnomeEventIdsObj["global"]["props"]["display"].push(global.display.connect('window-created', async (display, newWindowObj) => {
            //log("window-created");
            let wasClosed = false;
            let unmanagedEventId = newWindowObj.connect('unmanaged', () => {wasClosed = true;});
            
            let outOfTime = true;
            for (let i=0; i<=5000; i+=50) {
                if (wasClosed || this.extensionInst === null) {
                    newWindowObj.disconnect(unmanagedEventId);
                    return;
                }
                if (newWindowObj.get_wm_class() !== null) {
                    outOfTime = false;
                    break;
                }
                else {
                    await this.delay(50);
                }
            }

            newWindowObj.disconnect(unmanagedEventId);

            if (this.extensionInst === null || newWindowObj.get_window_type() !== Meta.WindowType.NORMAL || newWindowObj.is_skip_taskbar() || newWindowObj.is_override_redirect()) {
                return;
            }

            if (outOfTime) {
                this.destroy({ full: false, restorePrimaryMonitor: false });
                this._init();
                return;
            }

            let newWindowId = newWindowObj.get_id();
            let newWindowMonitorIndex = newWindowObj.get_monitor();
            let newWindowWsIndex = (this.wssOnlyOnPrimary && newWindowMonitorIndex !== this.mainMonitorIndex) ? 0 : newWindowObj.get_workspace().index();

            this.winContRepr[newWindowMonitorIndex][newWindowWsIndex].unshift(newWindowObj);
            this.winIdsMeta[newWindowId] = {"monitorIndex":newWindowMonitorIndex, "wsIndex":newWindowWsIndex};
            this.workspaceButtons.add_window_icon("l", newWindowObj, newWindowMonitorIndex, newWindowWsIndex);
        }));

        // a window leaves a monitor if it's a/ closed or b/ moved to another monitor
        // when moved to another monitor, it is possible to also be moved to another workspace, but we don't care about that - we just move it to the monitor
        // note that if the window-added (to workspace) event triggers before this one, it will move it to both the right workspace and monitor, and this function will return because everything matches
        this.gnomeEventIdsObj["global"]["props"]["display"].push(global.display.connect('window-left-monitor', (display, oldMonitorIndex, windowObj) => {
            // don't want to check normal here in case a not normal window posing as normal (beore window object fully loading on wayland under xwayland)
            //log("window left monitor");
            
            let newMonitorIndex = windowObj.get_monitor(); // if window was closed this returns -1
            let windowId = windowObj.get_id();
            if (this.winIdsMeta[windowId] === undefined) {
                return;
            }
            let oldSavedMonitorIndex = this.winIdsMeta[windowId]["monitorIndex"];

            // if window entered workspace triggers before this event, it has already moved it to the right monitor, so have nothing left to do
            if (oldSavedMonitorIndex === newMonitorIndex) {
                return;
            }

            let oldWsIndex = this.winIdsMeta[windowId]["wsIndex"];
            let oldWindowIndex = this.winContRepr[oldMonitorIndex][oldWsIndex].indexOf(windowObj);

            if (newMonitorIndex < 0) {
                //log("window closed");
                this.workspaceButtons.remove_window_icon(oldMonitorIndex, oldWsIndex, oldWindowIndex);
                this.winContRepr[oldMonitorIndex][oldWsIndex].splice(oldWindowIndex, 1);
                delete this.winIdsMeta[windowId];
            }
            else {
                //log("window moved to another monitor");
                let newWsIndex = (this.wssOnlyOnPrimary && newMonitorIndex !== this.mainMonitorIndex) ? 0 : oldWsIndex;
                let newWindowIndex = 0;
                this.workspaceButtons.move_window_icon(oldMonitorIndex, oldWsIndex, oldWindowIndex, newMonitorIndex, newWsIndex, newWindowIndex);
                this.winContRepr[oldMonitorIndex][oldWsIndex].splice(oldWindowIndex, 1);
                this.winContRepr[newMonitorIndex][newWsIndex].unshift(windowObj);
                this.winIdsMeta[windowId] = {"monitorIndex":newMonitorIndex, "wsIndex":newWsIndex};
            }
        }));

        this.gnomeEventIdsObj["global"]["props"]["window_manager"].push(global.window_manager.connect("minimize", (wm, actor) => {
            //log("minimize");
            let windowObj = actor.get_meta_window();
            let windowId = windowObj.get_id();
            let monitorIndex = windowObj.get_monitor();
            let wsIndex = windowObj.get_workspace().index();
            if (this.wssOnlyOnPrimary && monitorIndex !== this.mainMonitorIndex) {
                wsIndex = 0;
            }
            // ABCD > minimize A > BCDA > minimize B > CDBA (window switcher seperates minimized and most recent minimized go to the front of the minimized windows)
            let firstMinimizedWindowObj = this.winContRepr[monitorIndex][wsIndex]?.find(windowObj => windowObj.minimized && windowObj.get_id() !== windowId);

            let oldWindowIndex = this.winContRepr[monitorIndex][wsIndex].indexOf(windowObj);
            this.winContRepr[monitorIndex][wsIndex].splice(oldWindowIndex, 1);

            let newWindowIndex = (firstMinimizedWindowObj === undefined) ? this.winContRepr[monitorIndex][wsIndex].length : this.winContRepr[monitorIndex][wsIndex].indexOf(firstMinimizedWindowObj);

            this.winContRepr[monitorIndex][wsIndex].splice(newWindowIndex, 0, windowObj);
            this.workspaceButtons.move_window_icon(monitorIndex, wsIndex, oldWindowIndex, monitorIndex, wsIndex, newWindowIndex);
        }));

        // Here, we're only concenred about focus changes of EXISTING windows on the SAME MONITOR AND WORKSPACE
        this.gnomeEventIdsObj["global"]["props"]["display"].push(global.display.connect("notify::focus-window", () => {
            //log("focus-changed");
            let newlyFocusedWindowObj = global.display.focus_window;
            if (!newlyFocusedWindowObj) return; // if last window in a workspace (empty workspace) is closed event will fire but there will be no focused window

            let monitorIndex = newlyFocusedWindowObj.get_monitor();

            // this is the only way I found to display AltTab in the current monitor - overriding primaryMonitor
            Main.layoutManager.primaryMonitor = Main.layoutManager.monitors[monitorIndex];

            let wsIndex = newlyFocusedWindowObj.get_workspace().index();
            if (this.wssOnlyOnPrimary && monitorIndex !== this.mainMonitorIndex) {
                wsIndex = 0;
            }
            
            let windowId = newlyFocusedWindowObj.get_id();
            if (this.winIdsMeta[windowId] === undefined) {
                return; // newly opened window
            }

            if (this.winIdsMeta[windowId]["monitorIndex"] !== monitorIndex || this.winIdsMeta[windowId]["wsIndex"] !== wsIndex) {
                return; // window has moved somewhere else which is reserved for the other handlers
            }

            if (this.winContRepr[monitorIndex][wsIndex][0] === newlyFocusedWindowObj) {
                return; // window is already at the front (for example workspace switch, or when another window was moved etc.)
            }
            
            let oldWindowIndex = this.winContRepr[monitorIndex][wsIndex].indexOf(newlyFocusedWindowObj);
            this.winContRepr[monitorIndex][wsIndex].splice(oldWindowIndex, 1);
            this.winContRepr[monitorIndex][wsIndex].unshift(newlyFocusedWindowObj);
            this.workspaceButtons.move_window_icon(monitorIndex, wsIndex, oldWindowIndex, monitorIndex, wsIndex, 0);
        }));
    }

    //////////////////////////////////////

    // used to detect when window move workspaces
    // if triggered before window-left-monitor, this handler will also move the window the new monitor (and then window-left-monitor won't do anything) 
    _add_window_added_event_to_workspace(wsIndex) {
        let workspaceObject = global.workspace_manager.get_workspace_by_index(wsIndex);

        workspaceObject._windowAddedEventId = workspaceObject.connect('window-added', (workspaceObj, windowObj) => {
            //log("window added to workspace");

            let windowId = windowObj.get_id();

            if (this.winIdsMeta[windowId] === undefined) {
                return; // new window opened - handled and properly placed by another event
            }

            let oldMonitorIndex = this.winIdsMeta[windowId]["monitorIndex"];
            let newMonitorIndex = windowObj.get_monitor();
            let oldWsIndex = this.winIdsMeta[windowId]["wsIndex"];
            let newWsIndex = (this.wssOnlyOnPrimary && newMonitorIndex !== this.mainMonitorIndex) ? 0 : workspaceObj.index();
            
            if (oldMonitorIndex === newMonitorIndex && oldWsIndex === newWsIndex) {
                return; // nothing to do
            }
            
            let oldWindowIndex = this.winContRepr[oldMonitorIndex][oldWsIndex].indexOf(windowObj);

            this.workspaceButtons.move_window_icon(oldMonitorIndex, oldWsIndex, oldWindowIndex, newMonitorIndex, newWsIndex, 0);
            this.winContRepr[oldMonitorIndex][oldWsIndex].splice(oldWindowIndex, 1);
            this.winContRepr[newMonitorIndex][newWsIndex].unshift(windowObj);
            this.winIdsMeta[windowId] = {"monitorIndex":newMonitorIndex, "wsIndex":newWsIndex};
        });
    }

    _debug_log_structures() {
        log("winContRepr");
        log(this.winContRepr);
        log("workspaceButtons.debug_get_container_representation_array()");
        log(this.workspaceButtons.debug_get_container_representation_array());
    }

    delay(durationMs) {
        return new Promise(resolve => {
            let timerId = setTimeout(() => {
                this.delayFuncPromises.delete(timerId);
                resolve();
            }, durationMs);

            this.delayFuncPromises.set(timerId, resolve);
        });
    }
}