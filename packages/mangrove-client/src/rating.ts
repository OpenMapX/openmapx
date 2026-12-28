/**
 * Stars (up to 5) for a rating of 0 to 100. https://open-reviews.net/standard/ maps one
 * to five stars to 0, 25, 50, 75 and 100. The other multiples of ten come from apps that
 * publish 20 points per star or 10 per half star, such as MapComplete and OpenMapX.
 */
export function ratingToStars(rating: number): number {
  const twentyPerStar = rating % 10 === 0 && rating % 25 !== 0;
  return twentyPerStar ? rating / 20 : rating / 25 + 1;
}
