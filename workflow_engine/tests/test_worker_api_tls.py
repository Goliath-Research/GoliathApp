"""Tests for worker REST client HTTPS enforcement (W4)."""

from __future__ import annotations

import os
import unittest
from unittest import mock

from goliath_worker.client import WorkflowRestClient
from goliath_worker.platform_env import (
    InsecureGatewayUrlError,
    resolve_api_base,
    validate_api_base_url,
)


class WorkerApiTlsTests(unittest.TestCase):
    def test_default_api_base_uses_https(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(resolve_api_base(), "https://localhost:8080/v1")

    def test_https_urls_accepted(self) -> None:
        self.assertEqual(
            validate_api_base_url("https://gateway.example.org/v1/"),
            "https://gateway.example.org/v1",
        )
        client = WorkflowRestClient(base_url="https://gateway.example.org/v1")
        self.assertEqual(client.base_url, "https://gateway.example.org/v1")

    def test_remote_http_rejected_even_with_loopback_opt_in(self) -> None:
        with mock.patch.dict(
            os.environ,
            {
                "GOLIATH_API_BASE": "http://gateway.example.org/v1",
                "GOLIATH_ALLOW_INSECURE_LOOPBACK_API": "1",
            },
            clear=True,
        ):
            with self.assertRaises(InsecureGatewayUrlError):
                resolve_api_base()
            with self.assertRaises(InsecureGatewayUrlError):
                WorkflowRestClient(base_url="http://gateway.example.org/v1")

    def test_loopback_http_requires_explicit_opt_in(self) -> None:
        for url in ("http://localhost:8080/v1", "http://127.0.0.1:8080/v1", "http://[::1]:8080/v1"):
            with mock.patch.dict(os.environ, {}, clear=True):
                with self.assertRaises(InsecureGatewayUrlError):
                    WorkflowRestClient(base_url=url)
            with mock.patch.dict(
                os.environ,
                {"GOLIATH_ALLOW_INSECURE_LOOPBACK_API": "1"},
                clear=True,
            ):
                client = WorkflowRestClient(base_url=url)
                self.assertEqual(client.base_url, url)

    def test_unsupported_scheme_rejected(self) -> None:
        with self.assertRaises(InsecureGatewayUrlError):
            validate_api_base_url("ftp://gateway.example.org/v1")


if __name__ == "__main__":
    unittest.main()
