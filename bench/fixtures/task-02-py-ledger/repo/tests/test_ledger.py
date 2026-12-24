import unittest

from src.ledger import InsufficientFunds, Ledger


class LedgerTest(unittest.TestCase):
    def setUp(self):
        self.ledger = Ledger()

    def test_deposit_and_balance(self):
        self.ledger.deposit("a", 10)
        self.ledger.deposit("a", 5.5)
        self.assertEqual(self.ledger.balance("a"), 15.5)

    def test_rejects_non_positive_and_non_finite(self):
        for bad in (0, -1, -0.01, float("inf"), float("nan")):
            with self.assertRaises(ValueError):
                self.ledger.deposit("a", bad)

    def test_withdraw_checks_balance(self):
        self.ledger.deposit("a", 5)
        with self.assertRaises(InsufficientFunds):
            self.ledger.withdraw("a", 6)
        self.assertEqual(self.ledger.balance("a"), 5)

    def test_transfer_checks_balance_and_is_atomic(self):
        self.ledger.deposit("a", 5)
        with self.assertRaises(InsufficientFunds):
            self.ledger.transfer("a", "b", 6)
        self.assertEqual(self.ledger.balance("a"), 5)
        self.assertEqual(self.ledger.balance("b"), 0)
        self.ledger.transfer("a", "b", 2)
        self.assertEqual((self.ledger.balance("a"), self.ledger.balance("b")), (3, 2))

    def test_total_is_exact_in_cents(self):
        for _ in range(10):
            self.ledger.deposit("a", 0.1)
        self.assertEqual(self.ledger.total(), 1.0)
        self.ledger.deposit("b", 0.2)
        self.assertEqual(self.ledger.total(), 1.2)


if __name__ == "__main__":
    unittest.main()
