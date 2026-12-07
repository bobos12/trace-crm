"""cross-campaign cooldown counts business days, 3 by default; campaigns that take prospects over

The cooldown column keeps its name but now means business days. Every campaign is set to 3 (the user's rule: three
business days between campaigns, whatever the campaign), and new campaigns default to 3.

``take_over_prospects``: prospects added to such a campaign stop receiving their other campaigns' emails.

Revision ID: a6d3e8f21c47
Revises: f3a9c2d17e86
Create Date: 2026-12-06 12:00:00
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = 'a6d3e8f21c47'
down_revision: str | None = 'f3a9c2d17e86'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.alter_column('campaigns', 'cross_campaign_cooldown_days', server_default='3')
    op.execute("UPDATE campaigns SET cross_campaign_cooldown_days = 3")
    op.add_column('campaigns', sa.Column('take_over_prospects', sa.Boolean(), server_default='false', nullable=False))


def downgrade() -> None:
    op.drop_column('campaigns', 'take_over_prospects')
    op.alter_column('campaigns', 'cross_campaign_cooldown_days', server_default='14')
