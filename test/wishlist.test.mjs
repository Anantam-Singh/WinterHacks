import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wishlistIdeas } from '../app/lib/ideas.mjs';

const titles = (wishlist) => wishlistIdeas({ wishlist, budget: 500, currency: 'INR' }).map((i) => i.title);

test('wishlist ideas keep numbers that belong to the gift', () => {
  assert.deepEqual(titles('65W charger\n3 pairs of socks\n1.5 litre flask'), [
    '65W charger',
    '3 pairs of socks',
    '1.5 litre flask',
  ]);
});

test('wishlist ideas still drop bullets and numbering', () => {
  assert.deepEqual(titles('- Books\n• Filter coffee\n1. Plants\n2) 2 mugs\n3)Chess set'), [
    'Books',
    'Filter coffee',
    'Plants',
    '2 mugs',
    'Chess set',
  ]);
});
