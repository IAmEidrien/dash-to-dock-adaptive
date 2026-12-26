import assert from 'node:assert/strict';
import test from 'node:test';

import {planDockFit} from '../dockFit.js';

function fit(available, options = {}) {
    return planDockFit({
        sizes: [16, 24, 32],
        available,
        canHideSecondary: true,
        secondaryHidden: false,
        restoreMargin: 4,
        measure: (size, appsOnly) => (appsOnly ? 3 : 5) * (size * 2 + 8),
        ...options,
    });
}

test('reserve both themed padding and scaled icon size at 200%', () => {
    const spaces = [360, 359, 216, 215, 168, 167, 120, 119, 120, 168, 216, 360];
    assert.deepEqual(spaces.map(space => {
        const {size, appsOnly, scroll} = fit(space);
        return [size, appsOnly, scroll];
    }), [
        [32, false, false], [32, true, false], [32, true, false],
        [24, true, false], [24, true, false], [16, true, false],
        [16, true, false], [16, true, true], [16, true, false],
        [24, true, false], [32, true, false], [32, false, false],
    ]);
});

test('fixed size and visibility opt-out remove only their associated stages', () => {
    assert.deepEqual(fit(200, {sizes: [32]}), {size: 32, appsOnly: true, length: 216, width: 100, scroll: true});
    assert.deepEqual(fit(320, {canHideSecondary: false}),
        {size: 24, appsOnly: false, length: 280, width: 100, scroll: false});
    assert.deepEqual(fit(350, {sizes: [32], canHideSecondary: false}),
        {size: 32, appsOnly: false, length: 360, width: 100, scroll: true});
});

test('restoration hysteresis preserves a fitting plan and never forces scroll', () => {
    assert.equal(fit(360, {secondaryHidden: true}).appsOnly, true);
    assert.equal(fit(364, {secondaryHidden: true}).appsOnly, false);
    const tighterSubset = fit(360, {secondaryHidden: true, measure: (_, only) => only ? 365 : 360});
    assert.equal(tighterSubset.scroll, false);
    assert.equal(tighterSubset.appsOnly, false);
});

test('launcher width is sacrificed before any visibility or size change', () => {
    const testFit = available => planDockFit({
        sizes: [16, 24, 32],
        available,
        canHideSecondary: true,
        preferredWidth: 200,
        measure: (size, appsOnly, width) => size * width / 25 + (appsOnly ? 0 : 30),
    });
    const capacities = [286, 235, 158, 157, 127, 63];
    const stages = capacities.map(testFit);
    assert.deepEqual(stages.map(({size, width, appsOnly, scroll}) => [size, width, appsOnly, scroll]), [
        [32, 200, false, false], [32, 160, false, false], [32, 100, false, false],
        [32, 100, true, false], [24, 100, true, false], [16, 100, true, true],
    ]);
    assert.deepEqual(capacities.toReversed().map(testFit), stages.toReversed());
});

test('fixed sizing still reduces width and never hides opted-in secondary items', () => {
    const testFit = available => planDockFit({
        sizes: [32], available, preferredWidth: 300, canHideSecondary: false,
        measure: (size, appsOnly, width) => size * width / 25 + (appsOnly ? 0 : 30),
    });
    assert.equal(testFit(414).width, 300);
    assert.equal(testFit(413).width, 295);
    assert.deepEqual(testFit(157), {size: 32, appsOnly: false, length: 158, width: 100, scroll: true});
});
