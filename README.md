# Inaccurate Drive simulator

A browser simulator for the **Inaccurate Drive**, a stereo guitar pedal concept that rolls new settings on every note: drive, high-pass and low-pass, EQ bump, stereo position, false mono, chance to cut out, synth blend, pitch shift, octave, and a random modulation (chorus, phaser or flanger).

**Play it:** https://yattmeo.github.io/inaccurate-drive/

## How to use

1. Press **Play** to hear a DI loop through the pedal, a Neural Amp Modeler amp and a cabinet IR.
2. Or press **Use my guitar** to play live through your audio interface (Chrome or Edge, with headphones).
3. Turn **Random**, **Lower** and **Upper** on the pedal. Use **Bypass** and **Hold**.
4. Tune how far each stage can move in **What it rolls**. Save presets and record MP3s in **Save and record**.

## Controls

- **Random**: how far each roll can move, and how easily a note starts a roll.
- **Lower / Upper**: the window the values stay inside. Set Lower above Upper to pick only the extremes.
- **Bypass**: effect on or off. **Hold**: freeze the current roll.

## Files

- `index.html`: the page.
- `pedal-worklet.js`: the pedal DSP (note detection, roll engine, all stages) as an AudioWorklet.
- `nam/`: Neural Amp Modeler engine for the web (`neural-amp-modeler-wasm` by TONE3000).
- `models/`, `irs/`, `di/`: amp models, cabinet IRs and DI loops from the TONE3000 open library.
- `lame.min.js`: MP3 encoder for recordings (lamejs).

## Credits and licences

- Neural Amp Modeler by Steven Atkinson. Web engine, models, IRs and DI loops: TONE3000 `neural-amp-modeler-wasm`, MIT licence.
- lamejs MP3 encoder, LGPL licence.
- Pedal concept and simulator: Matthew Yeo.
