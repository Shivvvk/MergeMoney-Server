const { emailKey, caseInsensitive } = require('../utils/identity');
const User = require('../model/user');

const userDao = {
    findByEmail: async (email) => {
        const key = emailKey(email);
        if (!key) return null;
        const matches = await User.find({ email: key }).collation(caseInsensitive).limit(2);
        // Never silently select a different account if legacy records collide.
        if (matches.length > 1) throw new Error('Ambiguous account email');
        return emailKey(matches[0]?.email) === key ? matches[0] : null;
    },

    create: async (userData) => {
        const newUser = new User({ ...userData, email: emailKey(userData.email) });
        try {
            return await newUser.save();
        } catch (error) {
            if (error.code === 11000) {
                const err =  new Error()
                err.code = 'USER_EXIST';
                throw err;
            } else {
                console.log(error);
                const err = new Error('Something went wrong while communicating with DB');
                err.code = 'INTERNAL_SERVER_ERROR';
                throw err;
            }
        }
    }
};

module.exports = userDao;