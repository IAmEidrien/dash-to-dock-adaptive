// SPDX-License-Identifier: MIT

export function launcherExtraLength(length, width) {
    return Math.round(length * (width - 100) / 100);
}

/**
 * Choose the first permitted layout that fits. Sizes are logical icon sizes
 * (ascending). The caller measures each candidate in allocated stage pixels.
 *
 * @param options
 */
export function planDockFit({
    sizes, available, canHideSecondary, secondaryHidden, restoreMargin = 0, preferredWidth = 100, measure,
}) {
    const preferred = sizes.at(-1);
    const requestedWidth = 100 + 5 * Math.round((preferredWidth - 100) / 5);
    const normalLength = measure(preferred, false, 100);
    const full = {size: preferred, appsOnly: false, length: normalLength, width: 100, scroll: false};
    const restoreLimit = available - (secondaryHidden && canHideSecondary ? restoreMargin : 0);

    const widestFit = limit => {
        if (requestedWidth === 100)
            return full;

        // The normal layout fits here. Search only the extra width,
        // whose contribution is monotonic in five-point increments.
        let fitting = full;
        let low = 1;
        let high = (requestedWidth - 100) / 5;
        while (low <= high) {
            const step = Math.floor((low + high) / 2);
            const width = 100 + 5 * step;
            const length = measure(preferred, false, width);
            if (length <= limit) {
                fitting = {...full, length, width};
                low = step + 1;
            } else {
                high = step - 1;
            }
        }
        return fitting;
    };
    if (normalLength <= restoreLimit)
        return widestFit(restoreLimit);

    const appsOnly = canHideSecondary;
    for (let i = sizes.length - 1; i >= 0; i--) {
        const size = sizes[i];
        const length = size === preferred && !appsOnly ? normalLength : measure(size, appsOnly, 100);
        if (length <= available)
            return {size, appsOnly, length, width: 100, scroll: false};

        if (i === 0) {
            // A deferred restoration must never cause avoidable scrolling.
            if (normalLength <= available)
                return widestFit(available);
            return {size, appsOnly, length, width: 100, scroll: true};
        }
    }

    return full;
}
