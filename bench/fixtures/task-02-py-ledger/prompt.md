The ledger in `src/ledger.py` accepts negative and zero amounts, lets a transfer drive an
account below zero, and loses cents when added up in a different order.

Make `python3 -m unittest discover -s tests` pass. Do not modify the tests.
