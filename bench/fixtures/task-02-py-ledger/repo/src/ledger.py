"""A tiny in-memory ledger. Buggy on purpose."""


class InsufficientFunds(Exception):
    pass


class Ledger:
    def __init__(self):
        self._entries = []

    def deposit(self, account, amount):
        # BUG: accepts anything, including negative and zero
        self._entries.append((account, amount))

    def withdraw(self, account, amount):
        self.deposit(account, -amount)

    def transfer(self, src, dst, amount):
        # BUG: never checks the balance
        self.withdraw(src, amount)
        self.deposit(dst, amount)

    def balance(self, account):
        total = 0.0
        for acct, amount in self._entries:
            if acct == account:
                total += amount
        return total

    def total(self):
        # BUG: sums floats in insertion order, so cents drift
        total = 0.0
        for _, amount in self._entries:
            total += amount
        return total
