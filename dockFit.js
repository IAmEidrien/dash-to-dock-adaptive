// SPDX-License-Identifier: MIT

/**
 * Choose the first permitted layout that fits. Sizes are logical icon sizes
 * (ascending). The caller measures each candidate in allocated stage pixels.
 *
 * @param options
 */
export function planDockFit({
    sizes, available, canHideSecondary, secondaryHidden, restoreMargin = 0, measure,
}) {
    const preferred = sizes.at(-1);
    const fullLength = measure(preferred, false);
    const full = {size: preferred, appsOnly: false, length: fullLength, scroll: false};
    if (fullLength <= available - (secondaryHidden && canHideSecondary ? restoreMargin : 0))
        return full;

    const appsOnly = canHideSecondary;
    for (let i = sizes.length - 1; i >= 0; i--) {
        const size = sizes[i];
        const length = size === preferred && !appsOnly ? fullLength : measure(size, appsOnly);
        if (length <= available)
            return {size, appsOnly, length, scroll: false};

        if (i === 0) {
            // Hysteresis may defer a restoration, but it must never cause
            // scrolling while another permitted layout fits.
            if (fullLength <= available)
                return full;
            return {size, appsOnly, length, scroll: true};
        }
    }

    return full;
}
