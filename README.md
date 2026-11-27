# Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/smrfkeenam-hue/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/smrfkeenam-hue/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

[Competition](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A program (`main.ts`, Node 22, standard library only) that losslessly
compresses 8 screenshots of 1280×720 into the smallest possible PNGs, inside
one 60-second wall-clock budget for the whole set.

How it works:

- **Decode** the stored RGBA input (colour type 6) with a small PNG reader.
- **Analyse** each image: opaque? grey? how many distinct colours? Is there
  one colour every transparent pixel shares, so a tRNS key can stand in for
  an alpha channel?
- **Forms**: a palette when there are at most 256 colours (first-occurrence
  and luminance order), otherwise grey / RGB / grey+alpha / RGBA channels,
  with a tRNS key where one applies.
- **Screen** every form against every filter choice (fixed filters, minsum,
  distinct-pairs, per-row brute force where it pays) by compressing the
  filtered bytes with zlib level 6 and keeping the smallest.
- **Deflate** the winner with an own zopfli-style optimal-parsing deflate:
  hash-chain longest matches, a dynamic-programming parse over
  Huffman-derived literal/match costs, dynamic Huffman blocks split at the
  symbol level so matches may still reach across a block. Falls back to
  zlib level 9 when that is smaller.
- **Write** a minimal valid PNG: IHDR, PLTE and tRNS only when the form
  needs them, one IDAT holding one zlib stream, IEND.

The work budget is set by the size of the data, never by the clock, so two
runs produce byte-identical output. Input `/input/<id>/image.png`, output
`/output/<id>/image.png`, ids `i001`–`i008`.

Practice set (kit's 8 screenshots), scored by the kit's own scorer:
737,385 of 1,000,000 (8/8 answered, all checks pass), well above the house
baseline fixed-paeth 1.0.0 (~420,000). Whole-set wall time about 46 s of
the 60 s budget; two runs are byte-identical.
