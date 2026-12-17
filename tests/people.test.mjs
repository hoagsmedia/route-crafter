import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {People,fallbackName} from '../lib/people.mjs';

test('people are shown by name: the tailnet\'s, their own choice over it, or one made from the login',()=>{
  const people=new People(new DatabaseSync(':memory:'),{'maria@example.com':'Maria Lopez'});
  assert.equal(people.name('maria@example.com'),'Maria Lopez');
  assert.equal(people.name('samrivera823@example.com'),'Samrivera');
  assert.equal(fallbackName('alex.rivera@example.com'),'Alex Rivera');
  people.seen('samrivera823@example.com','samrivera823@example.com');assert.equal(people.name('samrivera823@example.com'),'Samrivera','a name that is just the login is ignored');
  people.seen('samrivera823@example.com','Sam Rivera');assert.equal(people.name('samrivera823@example.com'),'Sam Rivera');
  assert.equal(people.choose('samrivera823@example.com','  Sammy  '),'Sammy');
  people.seen('samrivera823@example.com','Sam Rivera');assert.equal(people.name('samrivera823@example.com'),'Sammy','their own choice wins over the tailnet');
  people.choose('samrivera823@example.com','');assert.equal(people.name('samrivera823@example.com'),'Samrivera');
});

test('the account keeps the latest units choice',()=>{
  const people=new People(new DatabaseSync(':memory:'));
  assert.equal(people.units('a@x'),null);
  assert.deepEqual(people.chooseUnits('A@x','metric',100,1000),{units:'metric',at:100});
  assert.deepEqual(people.chooseUnits('a@x','imperial',50,1000),{units:'metric',at:100},'an older choice sent late does not win');
  assert.deepEqual(people.chooseUnits('a@x','device',5000,1000),{units:'device',at:1000},'a clock ahead counts as now');
  assert.throws(()=>people.chooseUnits('a@x','furlongs',2000));assert.throws(()=>people.chooseUnits('a@x','metric',-1));
});
