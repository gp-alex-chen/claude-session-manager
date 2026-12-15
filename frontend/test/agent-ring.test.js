import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentRing } from '../src/sessions/agent-ring.js';

function fixture() {
  const listeners = new Map(), windowListeners = new Map(), calls = [];
  let documentRef;
  class Node {
    constructor(tag, cls = '', text = '') {
      this.tag = tag;this.className = cls;this.textContent = text;this.children = [];this.dataset = {};this.listeners = new Map();this.attributes = new Map();
      this.style = { setProperty(name, value) { this[name] = value; } };
      this.classList = { add: name => { this.className += ' ' + name; }, contains: name => this.className.split(' ').includes(name) };
    }
    set innerHTML(value) { this.markup = value;this.children = []; }
    append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
    appendChild(node) { node.parentNode = this;this.children.push(node);return node; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    focus() { documentRef.activeElement = this;this.listeners.get('focus')?.({target:this}); }
    click() { return this.listeners.get('click')?.({stopPropagation(){},target:this}); }
  }
  documentRef = {body:new Node('body'),addEventListener:(type,fn)=>listeners.set(type,fn),removeEventListener:(type,fn)=>{if(listeners.get(type)===fn)listeners.delete(type);}};
  const windowRef = {innerWidth:800,innerHeight:600,addEventListener:(type,fn)=>windowListeners.set(type,fn),removeEventListener:(type,fn)=>{if(windowListeners.get(type)===fn)windowListeners.delete(type);}};
  const ring = createAgentRing({documentRef,windowRef,el:(...args)=>new Node(...args),onSelect:(...args)=>calls.push(args)});
  const anchor = new Node('button');anchor.getBoundingClientRect=()=>({left:180,right:204,top:150,bottom:174});
  documentRef.body.appendChild(anchor);
  const root=()=>documentRef.body.children.find(node=>node.id==='agent-ring');
  const items=()=>root().children.filter(node=>node.className.includes('agent-ring-item'));
  const key=key=>root().listeners.get('keydown')({key,preventDefault(){},stopPropagation(){}});
  return {ring,documentRef,windowRef,listeners,windowListeners,calls,anchor,root,items,key,Node};
}
const providers = [{id:'claude',name:'Claude'},{id:'codex',name:'Codex'},{id:'antigravity',name:'Antigravity'}];

test('agent ring shows bundled marks and launches only the selected Agent in the chosen directory', () => {
  const f=fixture();f.ring.open('work',providers,{currentTarget:f.anchor});
  assert.equal(f.root().hidden,false);assert.equal(f.anchor.attributes.get('aria-expanded'),'true');assert.equal(f.calls.length,0);
  assert.deepEqual(f.items().map(node=>node.dataset.provider),['claude','codex','antigravity']);
  assert.ok(f.items().every(node=>node.children[0].markup.includes('<svg')));
  const selected=f.items()[2];selected.focus();assert.equal(f.root().children.find(n=>n.className==='agent-ring-label').textContent,'Antigravity');
  selected.click();selected.click();assert.deepEqual(f.calls,[['work','antigravity']]);assert.equal(f.root().hidden,true);
});

test('arrow keys move focus, Escape restores the trigger, and outside dismissal keeps outside focus', () => {
  const f=fixture();f.ring.open('work',providers,{currentTarget:f.anchor});
  f.key('ArrowRight');assert.equal(f.documentRef.activeElement.dataset.provider,'codex');
  f.key('End');assert.equal(f.documentRef.activeElement.dataset.provider,'antigravity');
  f.key('ArrowRight');assert.equal(f.documentRef.activeElement.dataset.provider,'claude');
  f.key('Escape');assert.equal(f.documentRef.activeElement,f.anchor);assert.equal(f.anchor.attributes.get('aria-expanded'),'false');
  f.ring.open('work',providers,{currentTarget:f.anchor});
  const outside=new f.Node('input');outside.focus();f.listeners.get('pointerdown')({target:outside});
  assert.equal(f.documentRef.activeElement,outside);assert.equal(f.root().hidden,true);assert.equal(f.listeners.size,0);
});

test('reopening for another project rejects stale item clicks and switching the trigger toggles the ring', () => {
  const f=fixture();f.ring.open('first',providers,{currentTarget:f.anchor});const old=f.items()[0];
  const next=new f.Node('button');f.ring.open('second',providers,{currentTarget:next,clientX:300,clientY:200});
  old.click();assert.equal(f.calls.length,0);f.items()[1].click();assert.deepEqual(f.calls,[['second','codex']]);
  f.ring.open('work',providers,{currentTarget:f.anchor});f.ring.open('work',providers,{currentTarget:f.anchor});assert.equal(f.root().hidden,true);
});

test('viewport corners keep the full ring onscreen and resize/stop release popup listeners', () => {
  const f=fixture();f.ring.open('work',providers,{clientX:799,clientY:599});
  assert.equal(parseFloat(f.root().style.left),632);assert.equal(parseFloat(f.root().style.top),432);
  f.windowListeners.get('resize')();assert.equal(f.root().hidden,true);
  f.ring.open('work',providers,{clientX:0,clientY:0});assert.equal(f.root().style.left,'8px');assert.equal(f.root().style.top,'8px');
  f.ring.stop();assert.equal(f.listeners.size,0);assert.equal(f.windowListeners.size,0);
});

test('compact ring keeps Agent targets around the center without staggered entry delays', () => {
  const f=fixture();f.ring.open('work',providers,{currentTarget:f.anchor});
  for (const item of f.items()) {
    const x=parseFloat(item.style['--agent-ring-x']),y=parseFloat(item.style['--agent-ring-y']);
    assert.ok(Math.abs(Math.hypot(x,y)-56)<1,'targets sit on the approved compact orbit');
    assert.ok(!item.style.animationDelay || item.style.animationDelay==='0ms','all choices enter together');
  }
  f.items()[1].click();assert.deepEqual(f.calls,[['work','codex']]);
});

test('terminal output scrolling keeps the ring open while scrolling its project list dismisses it', () => {
  const f=fixture();f.ring.open('work',providers,{currentTarget:f.anchor});
  f.listeners.get('scroll')({target:new f.Node('terminal-viewport')});assert.equal(f.root().hidden,false);
  f.listeners.get('scroll')({target:f.documentRef.body});assert.equal(f.root().hidden,true);
});

test('rebindAnchor transfers aria state, position, and Escape focus restoration to a replacement trigger', () => {
  const f=fixture();f.ring.open('work',providers,{currentTarget:f.anchor});
  const replacement=new f.Node('button');
  replacement.getBoundingClientRect=()=>({left:300,right:324,top:260,bottom:284});
  f.documentRef.body.appendChild(replacement);

  assert.equal(f.ring.rebindAnchor(replacement),true);
  assert.equal(f.anchor.attributes.get('aria-expanded'),'false');
  assert.equal(replacement.attributes.get('aria-expanded'),'true');
  assert.equal(replacement.attributes.get('aria-controls'),'agent-ring');
  assert.equal(f.root().style.left,'232px');
  assert.equal(f.root().style.top,'192px');

  f.key('Escape');
  assert.equal(f.root().hidden,true);
  assert.equal(f.documentRef.activeElement,replacement);
  assert.equal(replacement.attributes.get('aria-expanded'),'false');

  f.ring.open('work',providers,{currentTarget:replacement});
  assert.equal(f.ring.rebindAnchor(null),false);
  assert.equal(f.root().hidden,true);
});
