// Real Windows only, by hand: node test/uia.windows.js
// Opens a small test window, then finds, clicks, fills and reads its controls the way Cortex does.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import koffi from 'koffi';
import { ScreenControl } from '../src/main/control.js';
import { UiElements } from '../src/main/uiElements.js';
import { WinInput } from '../src/main/winInput.js';

const FORM = `
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object Windows.Forms.Form -Property @{ Text='Cortex UIA test'; Width=520; Height=460; Left=80; Top=60; StartPosition='Manual'; TopMost=$true }
function Add($type, $props) { $c = New-Object "Windows.Forms.$type" -Property $props; $f.Controls.Add($c); $c }
$count = 0
$b = Add 'Button' @{ Text='Press me'; Left=20; Top=20; Width=120; AccessibleName='Press me' }
$b.Add_Click({ $script:count++; $b.Text = "Pressed $script:count"; $b.AccessibleName = $b.Text })
$null = Add 'Button' @{ Text='Cannot'; Left=160; Top=20; Width=120; Enabled=$false }
$null = Add 'TextBox' @{ Text='old'; Left=20; Top=60; Width=300; AccessibleName='Your name' }
$null = Add 'TextBox' @{ Text='secret'; Left=20; Top=100; Width=300; UseSystemPasswordChar=$true; AccessibleName='Password' }
$null = Add 'CheckBox' @{ Text='Remember'; Left=20; Top=140; Width=150 }
$null = Add 'TextBox' @{ Multiline=$true; Left=20; Top=250; Width=460; Height=120; AccessibleName='Notes'; Text=('line of text ' * 900) ; MaxLength=0 }
$f.Add_Shown({ $f.Activate(); [Console]::WriteLine('ready') })
[Windows.Forms.Application]::Run($f)`;

const koffiMetrics = () => { const f = koffi.load('user32.dll').func('__stdcall', 'GetSystemMetrics', 'int', ['int']); return [f(0), f(1)]; };
// A newer kind of app (WPF), for the slider.
const SLIDER = `
Add-Type -AssemblyName PresentationFramework
$w = [Windows.Markup.XamlReader]::Parse('<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" Title="Cortex slider test" Width="400" Height="200" Left="600" Top="60" WindowStartupLocation="Manual"><StackPanel><Slider AutomationProperties.Name="Volume" Maximum="100"/><TextBox AutomationProperties.Name="City" Text="Haifa"/><TextBox AutomationProperties.Name="Story"/></StackPanel></Window>')
$w.Content.Children[2].Text = 'line of text ' * 900
$w.Add_ContentRendered({ $w.Activate(); [Console]::WriteLine('ready') })
$null = $w.ShowDialog()`;
const run = async (script) => {
  const p = spawn('powershell', ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => p.stdout.on('data', (d) => /ready/.test(d) && r()));
  await sleep(600);
  return p;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const app = await run(FORM);

const input = new WinInput();
const ui = new UiElements();
const [w, h] = koffiMetrics();
const quiet = { show() {}, move() {}, click() {}, typing() {}, hide() {} };
const control = new ScreenControl({ control: { shotWidth: 1366, cursorSpeed: 'fast' } }, {
  electron: {
    screen: { getPrimaryDisplay: () => ({ scaleFactor: 1, size: { width: w, height: h } }) },
    nativeImage: { createFromBitmap: () => ({ toJPEG: () => Buffer.from('x') }) },
  },
  input, ui, cursor: quiet, ownWindow: () => null, open: async () => {},
});

let elements = '';
const look = async () => {
  const start = performance.now();
  ({ elements } = await control.look());
  console.log(`--- look took ${Math.round(performance.now() - start)} ms, ${elements.split('\n').length} lines`);
  return elements;
};
const id = (name) => {
  const line = elements.split('\n').find((l) => l.includes(`"${name}`));
  assert.ok(line, `"${name}" is in the list:\n${elements}`);
  return Number(line.split(' ')[0]);
};
const line = (name) => elements.split('\n').find((l) => l.includes(`"${name}`)) || '';

let failed = 0;
const step = async (name, fn) => {
  const start = performance.now();
  try {
    await fn();
    console.log(`ok   ${name} (${Math.round(performance.now() - start)} ms)`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${name}: ${err.message}`);
  }
};

try {
  console.log(input.windows().map((x) => `${x.hwnd} ${x.front ? '*' : ' '} ${x.cls} "${x.title}" ${x.x},${x.y} ${x.w}x${x.h}`).join('\n'));
  control.begin();
  await step('desktop is ready', () => assert.equal(input.desktopReady(), true));
  await step('the list has every control', async () => {
    await look();
    console.log(elements);
    for (const n of ['Press me', 'Cannot', 'Your name', 'Password', 'Remember']) id(n);
    assert.match(line('Cannot'), /disabled/);
    assert.match(line('Your name'), /= "old"/);
    assert.match(line('Password'), /password/);
    assert.doesNotMatch(elements, /secret/);
    assert.match(line('Remember'), /unchecked/);
  });
  await step('click by number, and the number stays', async () => {
    const button = id('Press me');
    assert.equal(await control.act([{ do: 'click', el: button }]), 'Done.');
    await look();
    assert.equal(id('Pressed 1'), button);
  });
  await step('fill replaces the text, Hebrew too', async () => {
    assert.equal(await control.act([{ do: 'fill', el: id('Your name'), text: 'שלום Cortex 123' }]), 'Done.');
    await look();
    assert.match(line('Your name'), /= "שלום Cortex 123"/);
  });
  await step('passwords and disabled buttons are refused', async () => {
    assert.match(await control.act([{ do: 'fill', el: id('Password'), text: 'x' }]), /password field/);
    assert.match(await control.act([{ do: 'click', el: id('Cannot') }]), /disabled/);
    assert.equal((await control.readText(id('Notes'))).cut, true); // an older app: says that it may not be all
    await assert.rejects(control.readText(id('Password')), /password/);
  });
  await step('checkbox', async () => {
    await control.act([{ do: 'click', el: id('Remember') }]);
    await look();
    assert.match(line('Remember'), / checked/);
  });
  await step('slider goes straight to a value, and a newer app is filled too', async () => {
    const wpf = await run(SLIDER);
    try {
      await look();
      console.log(elements);
      const slider = id('Volume');
      assert.equal(await control.act([{ do: 'set', el: slider, value: 40 }, { do: 'fill', el: id('City'), text: 'תל אביב' }]), 'Done.');
      await look();
      assert.match(line('Volume'), /= 40/);
      assert.match(line('City'), /= "תל אביב"/);
      assert.match(await control.act([{ do: 'set', el: slider, value: 400 }]), /goes from 0 to 100/);
      const a = await control.readText(id('Story')); // long text comes in parts
      const b = await control.readText(id('Story'), 6000);
      assert.deepEqual([a.text.length, a.more, b.more], [6000, true, false]);
      assert.equal(a.text + b.text, 'line of text '.repeat(900));
    } finally {
      wpf.kill();
      await sleep(400);
    }
    await look();
  });
  await step('a window that comes in between is noticed, and a covered button still works', async () => {
    await look();
    const [, x, y] = line('Pressed 1').match(/ (\d+),(\d+)/).map(Number);
    const button = id('Pressed 1');
    const top = await run("Add-Type -AssemblyName System.Windows.Forms; $f = New-Object Windows.Forms.Form -Property @{ Text='In the way'; Width=600; Height=500; Left=60; Top=40; StartPosition='Manual'; TopMost=$true }; $f.Add_Shown({ $f.Activate(); [Console]::WriteLine('ready') }); [Windows.Forms.Application]::Run($f)");
    try {
      assert.match(await control.act([{ do: 'click', x, y }]), /"In the way" is at that place now/);
      assert.match(await control.act([{ do: 'type', text: 'x' }]), /came to the front/);
      assert.equal(await control.act([{ do: 'click', el: button }]), 'Done.');
    } finally {
      top.kill();
      await sleep(500);
    }
    await look();
    id('Pressed 2');
  });
  await step('held keys are let go', async () => {
    await input.keys('shift', { holdMs: 200 });
    assert.equal(input.isDown(0x10), false);
  });
  await step('an app that is gone gives a clear answer', async () => {
    const button = id('Pressed 2');
    app.kill();
    await sleep(500);
    assert.match(await control.act([{ do: 'click', el: button }]), /Element \d+: /);
  });
} finally {
  control.end();
  app.kill();
  ui.close();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
