RootTextBlock goldens (header stripped, hex) from rmscene 0.8.0 via textwrite-briefs/scripts/golden_roottext.py.

- hi.hex: --author 1 --counter 100 --text "Hi" (equals the hand-computed hex in the design)
- multi.hex: --author 1 --counter 100 --text 'Title line\nSecond para: a, b.\n\nLast'
- a2c200.hex: --author 2 --counter 200 --text "Hi" (counter needs a two-byte varuint)
