"""video accent color

Campaign emails and templates can pick the colour of the line under the video thumbnail and of the arrow in its button.
Additive only: empty means the existing orange.

Revision ID: f3a9c2d17e86
Revises: e5c1a7b39d24
Create Date: 2026-12-05 12:00:00.000000
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op


revision: str = 'f3a9c2d17e86'
down_revision: str | None = 'e5c1a7b39d24'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column('sequence_steps', sa.Column('video_accent_color', sa.String(length=7), nullable=True))
    op.add_column('email_templates', sa.Column('video_accent_color', sa.String(length=7), nullable=True))


def downgrade() -> None:
    op.drop_column('email_templates', 'video_accent_color')
    op.drop_column('sequence_steps', 'video_accent_color')
