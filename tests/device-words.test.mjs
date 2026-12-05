import test from 'node:test';
import assert from 'node:assert/strict';
import {say} from '../public/device.js';

test('instructions use the gestures of the device in hand', () => {
  const both='None yet. Right-click or long-press the map to add a waypoint. Or tap a route point and choose Make waypoint.';
  assert.equal(say(both,true),'None yet. Long-press the map to add a waypoint. Or tap a route point and choose Make waypoint.');
  assert.equal(say(both,false),'None yet. Right-click the map to add a waypoint. Or click a route point and choose Make waypoint.');
  assert.equal(say('Click the map to add points. Right-click to add a waypoint.',true),'Tap the map to add points. Long-press to add a waypoint.');
  assert.equal(say('Tap Save to keep it. Tapping again stops.',false),'Click Save to keep it. Clicking again stops.');
  assert.equal(say('Double-tap to zoom; long-press for more.',false),'Double-click to zoom; right-click for more.');
  assert.equal(say('Tapestry and clicker stay as they are.',false),'Tapestry and clicker stay as they are.');
  assert.equal(say(undefined),undefined);
});
