/**
 * Where the tray flyout goes (Batch DT3). Pure, so the cases Windows can
 * produce are tested without a screen: the taskbar on any edge, a second
 * monitor, a tray icon reported at 0,0 (Windows does this for an icon in the
 * overflow area before it was ever shown), a work area shorter than the
 * flyout.
 *
 * All values are in DIPs (Electron's screen and tray APIs already are). The
 * window carries its own transparent margin for the shadow, so the window
 * sits flush with the work area's edge and the panel inside it looks spaced.
 */

/**
 * Which edge the taskbar is on, from how the work area sits inside the
 * display. A hidden (auto-hide) taskbar leaves them equal: bottom.
 *
 * @param {{x:number,y:number,width:number,height:number}} bounds - display bounds
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @returns {'top'|'bottom'|'left'|'right'}
 */
function taskbarEdge(bounds, workArea) {
    if (workArea.y > bounds.y) return 'top';
    if (workArea.x > bounds.x) return 'left';
    if (workArea.width < bounds.width && workArea.x === bounds.x) return 'right';
    return 'bottom';
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * @param {object} args
 * @param {{x:number,y:number,width:number,height:number}|null} args.trayBounds
 * @param {{bounds:object, workArea:object}} args.display - the display the tray (or cursor) is on
 * @param {{width:number,height:number}} args.size - the window's wanted size
 * @returns {{x:number,y:number,width:number,height:number}} integer window bounds
 */
function flyoutBounds({ trayBounds, display, size }) {
    const { bounds, workArea } = display;
    const width = Math.min(size.width, workArea.width);
    const height = Math.min(size.height, workArea.height);
    const edge = taskbarEdge(bounds, workArea);

    const known = trayBounds && (trayBounds.width > 0 || trayBounds.height > 0 || trayBounds.x > 0 || trayBounds.y > 0);
    const right = workArea.x + workArea.width;
    const bottom = workArea.y + workArea.height;

    let x;
    let y;
    if (edge === 'left' || edge === 'right') {
        x = edge === 'left' ? workArea.x : right - width;
        const centreY = known ? trayBounds.y + trayBounds.height / 2 : bottom;
        y = clamp(centreY - height / 2, workArea.y, bottom - height);
    } else {
        y = edge === 'top' ? workArea.y : bottom - height;
        const centreX = known ? trayBounds.x + trayBounds.width / 2 : right;
        x = clamp(centreX - width / 2, workArea.x, right - width);
    }

    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

module.exports = { flyoutBounds, taskbarEdge };
