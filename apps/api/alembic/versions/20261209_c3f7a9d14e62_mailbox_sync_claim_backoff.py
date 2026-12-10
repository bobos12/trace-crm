"""mailbox sync claim and failure backoff

Reply sync can now be triggered every minute by an open Inbox or Engaged Prospects page as well as the engine.
sync_started_at claims a mailbox (a time-limited claim, so a crashed run frees it on its own); sync_failures and
sync_retry_at back a failing mailbox off exponentially instead of logging in to the mail server every minute.

Revision ID: c3f7a9d14e62
Revises: b8e4f1c92d05
Create Date: 2026-12-09 15:00:00
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = 'c3f7a9d14e62'
down_revision: str | None = 'b8e4f1c92d05'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('email_accounts', sa.Column('sync_started_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('email_accounts', sa.Column('sync_failures', sa.Integer(), nullable=False, server_default='0'))
    op.add_column('email_accounts', sa.Column('sync_retry_at', sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    for col in ('sync_retry_at', 'sync_failures', 'sync_started_at'):
        op.drop_column('email_accounts', col)
