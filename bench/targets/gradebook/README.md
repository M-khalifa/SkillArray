# gradebook

Weighted course grades (`gradebook.py`, Python 3, standard library only). Scores are `Decimal` values from 0 to 100, or `None` for a missing score.

Spec:
- `category_average(scores, drop_lowest)` ignores missing scores, then drops the `drop_lowest` lowest scores, but only when more than `drop_lowest` scores remain (a category is never emptied by dropping). It returns the mean, or `None` when there are no scores. A score outside 0-100 (or NaN) or a negative `drop_lowest` raises `ValueError`.
- `course_grade(categories)` takes `{ name: { weight, scores, drop_lowest? } }` (`weight` is a `Decimal`, int or string; a float is read by its decimal text, so `0.1` means exactly 1/10) and returns the weighted mean of the category averages. Categories without any score are left out and the remaining weights are rescaled, so the result is out of 100. No usable category gives `None`. A negative, NaN or infinite weight raises `ValueError`. A category whose weight is 0 adds nothing; when every category with scores has weight 0 there is no usable category and the result is `None`. The mean is computed exactly (not from the rounded category averages), so an exact tie such as 89.5 is never lost to rounding.
- `round_half_up(value, places)` rounds ties away from zero (0.25 to one place is 0.3, -0.25 is -0.3).
- `letter_grade(score)` rounds the score to a whole number first (half up), then gives A at 90 or more, B at 80, C at 70, D at 60, otherwise F.
- `report` returns text like `87.5 (B)`, or `no grades yet`. The number is the grade rounded half up to one place; the letter comes from the unrounded grade (rounded to a whole number as in `letter_grade`), not from the printed one-place number.
