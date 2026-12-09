from app.services.inbound import intent_of, latest_text

CAMPAIGN = """Hi Jimmie,

A single $10,000 bond is about $1,000 in premium. Our site is $299 a month.

Want me to put together a quick mockup for your agency? No cost, no call needed. Just reply "yes."

Trace Studio · 1101 S Milliken Ave, Ste E #450, Ontario, CA 91761
Not interested? Unsubscribe here: https://crm.trace-studio.tech/u/abc"""


def test_iphone_wrapped_quote_header_is_cut():
    """iPhone Mail wraps "On ... wrote:" over two lines; the quoted footer's "Not interested?" must not count."""
    body = ("How will the site be marketed and receive internet traffic.  I'm interested if it works.\nThanks\nJimmie\n\n"
            "Sent from my iPhone\n\n"
            "On Dec 9, 2026, at 12:20 PM, Travis Lopez <info@trace-studio.tech>\nwrote:\n\n" + CAMPAIGN)
    assert latest_text(body).endswith("Jimmie")
    assert intent_of(body)[0] == "positive"


def test_wrapped_header_without_signature():
    body = "Tell me more.\n\nOn Tue, Dec 8, 2026 at 9:00 AM Travis Lopez <\ninfo@trace-studio.tech> wrote:\n\n" + CAMPAIGN
    assert latest_text(body) == "Tell me more."
    assert intent_of(body)[0] == "positive"


def test_leaked_footer_alone_is_not_negative():
    assert intent_of("Explain further.\n\n" + CAMPAIGN)[0] != "negative"


def test_real_no_is_still_negative():
    body = "We stop doing bonds at midnight not interested\n\nOn Dec 9, 2026, at 1:00 PM, Travis wrote:\n" + CAMPAIGN
    assert intent_of(body)[0] == "negative"
