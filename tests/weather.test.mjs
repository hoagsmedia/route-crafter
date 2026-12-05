import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeNWS} from '../lib/weather.mjs';
test('US forecasts normalize temperature, wind, zero rain and missing gusts honestly',()=>{
  const first={startTime:'2026-11-13T10:00:00-08:00',temperature:32,temperatureUnit:'F',windSpeed:'5 to 10 mph',windDirection:'NW',probabilityOfPrecipitation:{value:0}};
  const w=normalizeNWS({properties:{periods:[first]}},{properties:{periods:[first,{...first,temperature:50,probabilityOfPrecipitation:{value:null}}]}});
  assert.equal(w.current.temperature_2m,0);assert.equal(w.current.wind_speed_10m,16);assert.equal(w.current.wind_direction_10m,315);assert.equal(w.current.wind_gusts_10m,null);assert.equal(w.daily.precipitation_probability_max[0],0);assert.equal(w.daily.temperature_2m_max[0],10);assert.equal(w.daily.sunrise[0],null);
});
