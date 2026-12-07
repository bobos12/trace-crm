"""video link saved per email: campaign steps and templates keep their own thumbnail link

Until now the link lived only on the video, so changing it (e.g. to a new demo for a follow-up) changed every email
using that video. Each step and template now keeps its own link. Backfilled with the link each one's video has now.

Revision ID: b8e4f1c92d05
Revises: a6d3e8f21c47
Create Date: 2026-12-06 22:00:00
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = 'b8e4f1c92d05'
down_revision: str | None = 'a6d3e8f21c47'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    for table in ('sequence_steps', 'email_templates'):
        op.add_column(table, sa.Column('video_link_url', sa.Text(), nullable=True))
        op.execute(f"UPDATE {table} t SET video_link_url = v.link_url FROM video_assets v "
                   f"WHERE v.id = t.video_asset_id AND v.link_url IS NOT NULL")


def downgrade() -> None:
    for table in ('sequence_steps', 'email_templates'):
        op.drop_column(table, 'video_link_url')
