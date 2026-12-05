"""website subscriptions: paying customers the website reports (POST /api/subscriptions/webhook)

Additive: two new tables, nothing existing changes. ``subscriptions`` holds one row per subscription at the payment
provider; ``subscription_events`` keeps every event once (unique ``event_id``) so the website can retry safely.

Revision ID: e5c1a7b39d24
Revises: d2b7f0a94c13
Create Date: 2026-12-05 12:00:00
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = 'e5c1a7b39d24'
down_revision: str | None = 'd2b7f0a94c13'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        'subscriptions',
        sa.Column('contact_id', sa.UUID(), nullable=False),
        sa.Column('provider', sa.String(length=40), nullable=False),
        sa.Column('external_id', sa.String(length=200), nullable=False),
        sa.Column('customer_ref', sa.String(length=200), nullable=True),
        sa.Column('plan_name', sa.String(length=200), nullable=True),
        sa.Column('amount_cents', sa.BigInteger(), nullable=True),
        sa.Column('currency', sa.String(length=3), server_default='usd', nullable=False),
        sa.Column('interval', sa.String(length=20), nullable=True),
        sa.Column('status', sa.String(length=20), server_default='active', nullable=False),
        sa.Column('started_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('current_period_end', sa.DateTime(timezone=True), nullable=True),
        sa.Column('cancel_at_period_end', sa.Boolean(), server_default=sa.text('false'), nullable=False),
        sa.Column('canceled_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('last_payment_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('last_payment_cents', sa.BigInteger(), nullable=True),
        sa.Column('paid_total_cents', sa.BigInteger(), server_default='0', nullable=False),
        sa.Column('last_event_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('id', sa.UUID(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.CheckConstraint("status in ('active', 'trialing', 'past_due', 'paused', 'canceled')",
                           name=op.f('ck_subscriptions_status')),
        sa.ForeignKeyConstraint(['contact_id'], ['contacts.id'], name=op.f('fk_subscriptions_contact_id_contacts'),
                                ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_subscriptions')),
        sa.UniqueConstraint('provider', 'external_id', name='uq_subscriptions_provider_external_id'),
    )
    op.create_index(op.f('ix_subscriptions_contact_id'), 'subscriptions', ['contact_id'], unique=False)
    op.create_index('ix_subscriptions_status_started', 'subscriptions', ['status', 'started_at'], unique=False)
    op.create_table(
        'subscription_events',
        sa.Column('event_id', sa.String(length=200), nullable=False),
        sa.Column('subscription_id', sa.UUID(), nullable=False),
        sa.Column('type', sa.String(length=40), nullable=False),
        sa.Column('occurred_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('received_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('amount_cents', sa.BigInteger(), nullable=True),
        sa.Column('data', postgresql.JSONB(astext_type=sa.Text()), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column('id', sa.UUID(), nullable=False),
        sa.ForeignKeyConstraint(['subscription_id'], ['subscriptions.id'],
                                name=op.f('fk_subscription_events_subscription_id_subscriptions'), ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_subscription_events')),
        sa.UniqueConstraint('event_id', name=op.f('uq_subscription_events_event_id')),
    )
    op.create_index(op.f('ix_subscription_events_subscription_id'), 'subscription_events', ['subscription_id'],
                    unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_subscription_events_subscription_id'), table_name='subscription_events')
    op.drop_table('subscription_events')
    op.drop_index('ix_subscriptions_status_started', table_name='subscriptions')
    op.drop_index(op.f('ix_subscriptions_contact_id'), table_name='subscriptions')
    op.drop_table('subscriptions')
